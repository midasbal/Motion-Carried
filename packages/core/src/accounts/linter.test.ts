import assert from "node:assert/strict";
import { test } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import { type Finding, lintRules } from "./linter.js";
import type { PolicyView, RuleView } from "./rules.js";
import { assertSafeToRemoveBootstrap, diffRules, LockoutRefused, SetupFailed } from "./setup.js";
import { delegatedSigner, type SignerRef } from "./signers.js";
import {
  checkTemplate,
  defaultThresholds,
  specView,
  TESTNET_POLICIES,
  TemplateRefused,
  templateRules,
} from "./template.js";

const contract = (n: number): string => StrKey.encodeContract(Buffer.alloc(32, n));
const account = (n: number): string => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));
const ACCOUNT = contract(1);
const TOKEN = contract(2);
const BATCH = contract(3);
const team: SignerRef[] = [1, 2, 3, 4].map((n) => delegatedSigner(account(n)));

const threshold = (n: number): PolicyView => ({
  address: TESTNET_POLICIES.threshold,
  kind: "threshold",
  threshold: n,
});
const limit = (): PolicyView => ({
  address: TESTNET_POLICIES.spendingLimit,
  kind: "spending-limit",
  limit: 100n,
  periodLedgers: 17_280,
});
const rule = (
  id: number,
  name: string,
  scope: RuleView["scope"],
  policies: PolicyView[],
  signers = team,
): RuleView => ({
  id,
  name,
  scope,
  validUntil: null,
  signers,
  policies,
});
const gov = rule(1, "governance", { kind: "call", contract: ACCOUNT }, [threshold(3)]);
const payout = rule(2, "payout XLM", { kind: "call", contract: TOKEN }, [threshold(2), limit()]);
const batch = rule(3, "batch", { kind: "call", contract: BATCH }, [threshold(2)]);
const ctx = { account: ACCOUNT, batchContracts: [BATCH] };
const codes = (f: Finding[], severity?: string): string[] =>
  f.filter((x) => !severity || x.severity === severity).map((x) => x.code);

test("the safe shape has no errors and no warnings", () => {
  const f = lintRules([gov, payout, batch], ctx);
  assert.deepEqual(codes(f, "error"), []);
  assert.deepEqual(codes(f, "warning"), []);
});

test("a Default rule next to a spending limit is the bypass", () => {
  const def = rule(0, "multisig", { kind: "default" }, [threshold(3)]);
  const f = lintRules([def, gov, payout, batch], ctx);
  assert.ok(codes(f, "error").includes("default-bypasses-limit"));
  assert.match(f.find((x) => x.code === "default-bypasses-limit")?.message ?? "", /skip the limit/);
});

test("an unlimited rule for the same token is a bypass unless it needs more approvals", () => {
  const sibling = rule(4, "payout plain", { kind: "call", contract: TOKEN }, [threshold(2)]);
  assert.ok(
    codes(lintRules([gov, payout, sibling], ctx), "error").includes("limit-bypass-sibling"),
  );
  const stricter = rule(4, "payout big", { kind: "call", contract: TOKEN }, [threshold(4)]);
  const f = lintRules([gov, payout, stricter], ctx);
  assert.ok(!codes(f, "error").includes("limit-bypass-sibling"));
  assert.ok(codes(f, "warning").includes("unlimited-path-stricter"));
});

test("a spending limit needs a call rule, a threshold and a token rule", () => {
  const onDefault = rule(5, "limit all", { kind: "default" }, [threshold(2), limit()]);
  assert.ok(codes(lintRules([gov, onDefault], ctx), "error").includes("limit-not-call-contract"));
  const alone = rule(6, "limit only", { kind: "call", contract: TOKEN }, [limit()]);
  assert.ok(codes(lintRules([gov, alone], ctx), "error").includes("limit-without-threshold"));
  const onBatch = rule(7, "batch limited", { kind: "call", contract: BATCH }, [
    threshold(2),
    limit(),
  ]);
  assert.ok(codes(lintRules([gov, onBatch], ctx), "error").includes("limit-on-batch-rule"));
});

test("thresholds the signers cannot meet, and over long names, are errors", () => {
  const impossible = rule(2, "payout XLM", { kind: "call", contract: TOKEN }, [
    threshold(5),
    limit(),
  ]);
  assert.ok(codes(lintRules([gov, impossible], ctx), "error").includes("threshold-above-signers"));
  const zero = rule(2, "payout XLM", { kind: "call", contract: TOKEN }, [threshold(0), limit()]);
  assert.ok(codes(lintRules([gov, zero], ctx), "error").includes("threshold-zero"));
  const long = rule(2, "payout stellar lumens", { kind: "call", contract: TOKEN }, [
    threshold(2),
    limit(),
  ]);
  assert.equal(Buffer.byteLength(long.name), 21);
  assert.ok(codes(lintRules([gov, long], ctx), "error").includes("name-too-long"));
  const ok = rule(2, "x".repeat(20), { kind: "call", contract: TOKEN }, [threshold(2), limit()]);
  assert.ok(!codes(lintRules([gov, ok], ctx)).includes("name-too-long"));
});

test("an account with no rule for itself can never change", () => {
  const f = lintRules([payout, batch], ctx);
  assert.ok(codes(f, "error").includes("no-governance"));
  const expired = { ...gov, validUntil: 100 };
  const g = lintRules([expired, payout], { ...ctx, ledger: 200 });
  assert.ok(codes(g, "error").includes("no-governance"));
  assert.ok(codes(g, "warning").includes("rule-expired"));
});

test("governance must need more approvals than payouts, and payouts without a limit are warned", () => {
  const weak = rule(1, "governance", { kind: "call", contract: ACCOUNT }, [threshold(1)]);
  assert.ok(
    codes(lintRules([weak, payout], ctx), "error").includes("governance-weaker-than-payout"),
  );
  const equal = rule(1, "governance", { kind: "call", contract: ACCOUNT }, [threshold(2)]);
  assert.ok(
    codes(lintRules([equal, payout], ctx), "warning").includes("governance-equal-to-payout"),
  );
  const equalText = lintRules([equal, payout], ctx).find(
    (x) => x.code === "governance-equal-to-payout",
  )?.message;
  assert.match(equalText ?? "", /execute/);
  assert.match(equalText ?? "", /spending limit only advises/);
  const unlimited = rule(2, "payout XLM", { kind: "call", contract: TOKEN }, [threshold(2)]);
  const f = lintRules([gov, unlimited], ctx);
  assert.deepEqual(codes(f, "error"), []);
  assert.ok(codes(f, "warning").includes("payout-without-limit"));
});

test("a threshold that is not a whole number from 1 refuses before anything is deployed", () => {
  const base = { signers: team, tokens: [{ contract: TOKEN, label: "XLM", limit: 100n }] };
  for (const bad of [Number.NaN, 1.5, 0, -1, 2 ** 32]) {
    assert.throws(
      () => checkTemplate({ ...base, governanceThreshold: bad }),
      (e: unknown) =>
        e instanceof TemplateRefused && e.findings.some((f) => f.code === "invalid-threshold"),
      `governance threshold ${bad}`,
    );
  }
  assert.throws(
    () =>
      checkTemplate({ ...base, tokens: [{ ...base.tokens[0], threshold: Number.NaN }] as never }),
    TemplateRefused,
  );
  assert.throws(() => checkTemplate({ ...base, payoutThreshold: 2.5 }), TemplateRefused);
  assert.doesNotThrow(() => checkTemplate({ ...base, governanceThreshold: 4, payoutThreshold: 2 }));
});

test("templates: defaults, shape and refusals", () => {
  assert.deepEqual(defaultThresholds(4), { payout: 2, governance: 3 });
  assert.deepEqual(defaultThresholds(1), { payout: 1, governance: 1 });
  const params = {
    signers: team,
    tokens: [{ contract: TOKEN, label: "XLM", limit: 100n }],
    batchContract: BATCH,
  };
  const rules = templateRules(params, ACCOUNT);
  assert.deepEqual(
    rules.map((r) => r.role),
    ["governance", "payout", "batch"],
  );
  assert.ok(
    rules.every((r) => r.scope.kind === "call"),
    "no Default rule in the template",
  );
  assert.deepEqual(
    checkTemplate(params).filter((f) => f.severity === "error"),
    [],
  );
  const view = specView(rules[1] as (typeof rules)[number], 2, TESTNET_POLICIES);
  assert.equal(view.policies.length, 2);
  assert.throws(
    () =>
      checkTemplate({
        ...params,
        tokens: [{ contract: TOKEN, label: "a long token label", limit: 1n }],
      }),
    TemplateRefused,
  );
  assert.throws(() => checkTemplate({ ...params, payoutThreshold: 9 }), TemplateRefused);
  assert.throws(
    () => checkTemplate({ ...params, governanceThreshold: 1, payoutThreshold: 3 }),
    /fewer than the payout rule/,
  );
  assert.throws(() => checkTemplate({ signers: [], tokens: [] }), TemplateRefused);
  const stranger = delegatedSigner(account(9));
  assert.throws(
    () => templateRules({ ...params, payoutSigners: [stranger] }, ACCOUNT),
    /not part of the team/,
  );
});

test("removing the bootstrap rule is refused unless governance is in place and proven", () => {
  const def = rule(0, "multisig", { kind: "default" }, [threshold(3)]);
  const ids = { bootstrap: 0, governance: 1 };
  const ok = () => assertSafeToRemoveBootstrap([def, gov, payout], ACCOUNT, ids, true, 1000);
  assert.doesNotThrow(ok);
  const refuse = (rules: RuleView[], proven = true, i = ids) =>
    assert.throws(
      () => assertSafeToRemoveBootstrap(rules, ACCOUNT, i, proven, 1000),
      LockoutRefused,
    );
  refuse([def, payout]); // no governance rule at all
  refuse([def, gov], false); // never exercised
  refuse([def, { ...gov, scope: { kind: "call", contract: TOKEN } }]); // not scoped to the account
  refuse([def, { ...gov, validUntil: 1100 }]); // about to expire
  refuse([def, rule(1, "governance", { kind: "call", contract: ACCOUNT }, [threshold(9)])]); // unmeetable
  refuse([
    def,
    rule(1, "governance", { kind: "call", contract: ACCOUNT }, [{ address: "C", kind: "unknown" }]),
  ]); // unreadable
  refuse([def, gov], true, { bootstrap: 1, governance: 1 });
});

test("the rules on chain are compared with the template", () => {
  const params = {
    signers: team,
    tokens: [{ contract: TOKEN, label: "XLM", limit: 100n }],
    batchContract: BATCH,
  };
  const specs = templateRules(params, ACCOUNT);
  const found = specs.map((s, i) => specView(s, i + 1, TESTNET_POLICIES));
  assert.deepEqual(diffRules(found, specs, TESTNET_POLICIES), []);
  const changed = found.map((r) =>
    r.name === "batch"
      ? {
          ...r,
          policies: [threshold(1)].map((p) => ({ ...p, address: TESTNET_POLICIES.threshold })),
        }
      : r,
  );
  assert.match(diffRules(changed, specs, TESTNET_POLICIES).join(), /batch/);
  assert.match(diffRules(found.slice(1), specs, TESTNET_POLICIES).join(), /was not found/);
});

test("governance that needs every signer is noted, and 4 signers get 2 and 3 by default", () => {
  const everyone = rule(1, "governance", { kind: "call", contract: ACCOUNT }, [threshold(4)]);
  const f = lintRules([everyone, payout], ctx);
  assert.ok(codes(f, "info").includes("governance-needs-everyone"));
  const everyoneText = f.find((x) => x.code === "governance-needs-everyone")?.message ?? "";
  assert.match(everyoneText, /one key is lost, no signer can be replaced and no rule can change/);
  assert.match(everyoneText, /payouts continue/);
  assert.deepEqual(defaultThresholds(4), { payout: 2, governance: 3 });
  assert.deepEqual(defaultThresholds(5), { payout: 3, governance: 4 });
  assert.deepEqual(defaultThresholds(6), { payout: 3, governance: 4 });
  // From four signers on: changes need more than payments, payments need two, one key can be lost.
  for (let n = 4; n <= 15; n++) {
    const { payout: p, governance: g } = defaultThresholds(n);
    assert.ok(p >= 2 && g > p && g <= n - 1, `${n}: ${p} and ${g}`);
  }
  assert.deepEqual(defaultThresholds(2), { payout: 2, governance: 2 });
  const two = lintRules(
    [
      rule(1, "governance", { kind: "call", contract: ACCOUNT }, [threshold(2)], team.slice(0, 2)),
      rule(
        2,
        "payout XLM",
        { kind: "call", contract: TOKEN },
        [threshold(2), limit()],
        team.slice(0, 2),
      ),
    ],
    ctx,
  );
  assert.ok(codes(two, "warning").includes("governance-equal-to-payout"));
});

test("two limited rules for one token and repeated rule names are errors", () => {
  const second = rule(4, "payout XLM 2", { kind: "call", contract: TOKEN }, [
    threshold(2),
    limit(),
  ]);
  const split = lintRules([gov, payout, second], ctx).find(
    (x) => x.code === "limit-split-across-rules",
  );
  assert.equal(split?.severity, "error");
  assert.deepEqual(split?.ruleIds, [2, 4]);
  assert.match(split?.message ?? "", /sum/);
  // A different token with its own limit is fine.
  const other = rule(4, "payout USD", { kind: "call", contract: contract(5) }, [
    threshold(2),
    limit(),
  ]);
  assert.ok(!codes(lintRules([gov, payout, other], ctx)).includes("limit-split-across-rules"));
  const twin = rule(4, "payout XLM", { kind: "call", contract: contract(5) }, [
    threshold(2),
    limit(),
  ]);
  const dup = lintRules([gov, payout, twin], ctx).find((x) => x.code === "duplicate-rule-name");
  assert.equal(dup?.severity, "error");
  assert.deepEqual(dup?.ruleIds, [2, 4]);
});

test("a limit that is not positive or too large, and a period out of range, are errors before any deployment", () => {
  const withLimit = (limitValue: bigint, periodLedgers: number) =>
    rule(2, "payout XLM", { kind: "call", contract: TOKEN }, [
      threshold(2),
      { ...limit(), limit: limitValue, periodLedgers },
    ]);
  const lint = (r: RuleView) => codes(lintRules([gov, r], ctx), "error");
  assert.deepEqual(lint(withLimit(100n, 17_280)), []);
  assert.ok(lint(withLimit(0n, 17_280)).includes("limit-not-positive"));
  assert.ok(lint(withLimit(-1n, 17_280)).includes("limit-not-positive"));
  assert.ok(lint(withLimit(1n << 127n, 17_280)).includes("limit-too-large"));
  assert.ok(lint(withLimit(100n, 0)).includes("period-invalid"));
  assert.ok(lint(withLimit(100n, 4_294_967_296)).includes("period-invalid"));
  const tokens = (limitValue: bigint, periodLedgers: number) => ({
    signers: team,
    tokens: [{ contract: TOKEN, label: "XLM", limit: limitValue, periodLedgers }],
  });
  assert.throws(() => checkTemplate(tokens(0n, 17_280)), /not positive/);
  assert.throws(() => checkTemplate(tokens(5n, 0)), /period/);
});

test("a template with a repeated token, rule name or signer is refused", () => {
  const base = { signers: team, tokens: [{ contract: TOKEN, label: "XLM", limit: 100n }] };
  assert.throws(
    () =>
      checkTemplate({
        ...base,
        tokens: [...base.tokens, { contract: TOKEN, label: "USD", limit: 1n }],
      }),
    /listed twice/,
  );
  assert.throws(
    () =>
      checkTemplate({
        ...base,
        tokens: [...base.tokens, { contract: contract(5), label: "XLM", limit: 1n }],
      }),
    /named "payout XLM"/,
  );
  assert.throws(
    () => checkTemplate({ ...base, signers: [...team, team[0] as SignerRef] }),
    /twice/,
  );
});

test("a rule is found only when name, scope, signers and policies all match", () => {
  const params = {
    signers: team,
    tokens: [{ contract: TOKEN, label: "XLM", limit: 100n }],
    batchContract: BATCH,
  };
  const specs = templateRules(params, ACCOUNT);
  const found = specs.map((s, i) => specView(s, i + 1, TESTNET_POLICIES));
  const named = (r: RuleView, patch: Partial<RuleView>) =>
    found.map((x) => (x === r ? { ...x, ...patch } : x));
  const pay = found.find((r) => r.name === "payout XLM") as RuleView;
  // Same name, another scope.
  const moved = diffRules(
    named(pay, { scope: { kind: "call", contract: contract(9) } }),
    specs,
    TESTNET_POLICIES,
  );
  assert.match(moved.join(), /another scope/);
  // Same name and scope, other signers.
  const fewer = diffRules(named(pay, { signers: team.slice(0, 2) }), specs, TESTNET_POLICIES);
  assert.match(fewer.join(), /different signer set/);
  // Same name and scope, another limit.
  const cheaper = diffRules(
    named(pay, { policies: [threshold(3), { ...limit(), limit: 5n }] }),
    specs,
    TESTNET_POLICIES,
  );
  assert.match(cheaper.join(), /does not carry the intended/);
  // One rule on chain cannot satisfy two specs.
  const twice = diffRules(
    [pay],
    [specs[1] as (typeof specs)[number], specs[1] as (typeof specs)[number]],
    TESTNET_POLICIES,
  );
  assert.match(twice.join(), /was not found/);
  // Lowercase addresses and hashes still match.
  const lower = named(pay, { scope: { kind: "call", contract: TOKEN.toLowerCase() } });
  assert.deepEqual(diffRules(lower, specs, TESTNET_POLICIES), []);
});

test("a setup that stops after deployment names the account and keeps the cause", () => {
  const cause = new LockoutRefused("the governance rule has not yet authorized a real call");
  const failed = new SetupFailed(ACCOUNT, [{ id: "deploy", step: "deploy" }], false, cause);
  assert.equal(failed.account, ACCOUNT);
  assert.equal(failed.cause, cause);
  assert.equal(failed.bootstrapRemoved, false);
  assert.equal(failed.steps.length, 1);
  assert.match(failed.message, new RegExp(ACCOUNT));
  assert.match(failed.message, /bootstrap rule 0 is still in place/);
  const late = new SetupFailed(
    ACCOUNT,
    [],
    true,
    new Error("The finished treasury fails the linter."),
  );
  assert.doesNotMatch(late.message, /still in place/);
});

test("a rule without a limit that can call a token is flagged for approve, and the safe template makes none", () => {
  const plain = rule(4, "payout plain", { kind: "call", contract: TOKEN }, [threshold(2)]);
  const f = lintRules([gov, plain], ctx);
  const hit = f.find((x) => x.code === "unlimited-rule-can-approve");
  assert.deepEqual(hit?.ruleIds, [4]);
  assert.match(hit?.message ?? "", /can approve a spender, which bypasses every spending limit/);
  const def = rule(0, "multisig", { kind: "default" }, [threshold(3)]);
  const viaDefault = lintRules([def, gov, payout, batch], ctx).find(
    (x) => x.code === "unlimited-rule-can-approve",
  );
  assert.match(viaDefault?.message ?? "", /any contract, including a token/);
  // Limited rules, the governance rule and the batch rule do not trip it.
  assert.ok(
    !lintRules([gov, payout, batch], ctx).some((x) => x.code === "unlimited-rule-can-approve"),
  );
  // Every rule the safe template creates, for one token with a limit and a batch contract.
  const made = templateRules(
    {
      signers: team,
      tokens: [{ contract: TOKEN, label: "XLM", limit: 100n }],
      batchContract: BATCH,
    },
    ACCOUNT,
  );
  const rules = made.map((spec, i) => specView(spec, i + 1, TESTNET_POLICIES));
  assert.ok(!lintRules(rules, ctx).some((x) => x.code === "unlimited-rule-can-approve"));
});

test("an expired governance rule is seen once the linter is given the ledger, and a batch rule is no payout rule", () => {
  const expired = { ...gov, validUntil: 100 };
  // Without a ledger the expired rule counts as live and the account looks sound.
  assert.deepEqual(codes(lintRules([expired, payout, batch], ctx), "error"), []);
  const f = lintRules([expired, payout, batch], { ...ctx, ledger: 200 });
  assert.ok(codes(f).includes("rule-expired"));
  assert.ok(codes(f, "error").includes("no-governance"));
  // Without the batch contract named, the batch rule is wrongly called a payout rule with no limit.
  assert.ok(
    lintRules([gov, payout, batch], { account: ACCOUNT }).some(
      (x) => x.code === "payout-without-limit" && x.ruleIds.includes(3),
    ),
  );
  assert.equal(
    lintRules([gov, payout, batch], ctx).some((x) => x.code === "payout-without-limit"),
    false,
  );
});

test("a weighted rule shows what it needs and is an error when its weights cannot reach it", () => {
  const weights = (list: number[]) => team.map((s, i) => ({ signer: s, weight: list[i] ?? 1 }));
  const weighted = (threshold: number, w: number[]): RuleView => ({
    ...gov,
    policies: [
      {
        address: TESTNET_POLICIES.weightedThreshold,
        kind: "weighted-threshold",
        threshold,
        weights: weights(w),
      },
    ],
  });
  const ok = lintRules([weighted(3, [2, 1, 1, 1]), payout, batch], ctx);
  const req = ok.find((x) => x.code === "weighted-requirement");
  assert.equal(req?.severity, "info");
  assert.match(req?.message ?? "", /total weight of 3 .*add up to 5; as few as 2 of its 4 signers/);
  const dead = lintRules([weighted(9, [2, 1, 1, 1]), payout, batch], ctx);
  assert.ok(codes(dead, "error").includes("weighted-unreachable"));
  const unread = lintRules(
    [
      {
        ...gov,
        policies: [{ address: TESTNET_POLICIES.weightedThreshold, kind: "weighted-threshold" }],
      },
      payout,
      batch,
    ],
    ctx,
  );
  assert.ok(codes(unread, "warning").includes("weighted-unread"));
});

test("a signer behind an unreviewed verifier, or a contract used as a signer, is a warning on the rule", () => {
  const stranger: SignerRef = {
    kind: "external",
    verifier: contract(7),
    keyData: new Uint8Array(32),
  };
  const odd = rule(
    4,
    "odd",
    { kind: "call", contract: ACCOUNT },
    [threshold(1)],
    [stranger, { kind: "delegated", address: contract(8) }],
  );
  const f = lintRules([gov, odd, payout, batch], ctx);
  assert.ok(codes(f, "warning").includes("unknown-verifier"));
  assert.ok(codes(f, "warning").includes("contract-delegate"));
});
