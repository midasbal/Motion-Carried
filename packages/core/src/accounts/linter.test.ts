import assert from "node:assert/strict";
import { test } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import { type Finding, lintRules } from "./linter.js";
import type { PolicyView, RuleView } from "./rules.js";
import { assertSafeToRemoveBootstrap, diffRules, LockoutRefused } from "./setup.js";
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

test("templates: defaults, shape and refusals", () => {
  assert.deepEqual(defaultThresholds(4), { payout: 3, governance: 4 });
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

test("governance that needs every signer is noted, and 4 signers get 3 and 4 by default", () => {
  const everyone = rule(1, "governance", { kind: "call", contract: ACCOUNT }, [threshold(4)]);
  const f = lintRules([everyone, payout], ctx);
  assert.ok(codes(f, "info").includes("governance-needs-everyone"));
  const everyoneText = f.find((x) => x.code === "governance-needs-everyone")?.message ?? "";
  assert.match(everyoneText, /one key is lost, no signer can be replaced and no rule can change/);
  assert.match(everyoneText, /payouts continue/);
  assert.deepEqual(defaultThresholds(4), { payout: 3, governance: 4 });
  assert.deepEqual(defaultThresholds(5), { payout: 3, governance: 4 });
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
