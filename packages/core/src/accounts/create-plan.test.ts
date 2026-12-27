import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import type { ClassicMemberPlan } from "../classic/carryover.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import {
  buildCreatePlan,
  type CreateInput,
  CreateRefused,
  createSetupParams,
  decideMode,
  deploySalt,
  estimateCreateCost,
  fundsProblem,
  handoverInstructions,
  memberKeysToSign,
  memberWeight,
  NEW_BATCH_CONTRACT,
  ownEntryEstimate,
  PERIOD_DAY_LEDGERS,
  PERIOD_WEEK_LEDGERS,
  type PlanSigner,
  planBody,
  renderCreatePlan,
  SETUP_FEE_ESTIMATES,
  signingKeyNames,
  spendableStroops,
} from "./create-plan.js";
import { delegatedSigner, ed25519Signer } from "./signers.js";
import { TemplateRefused } from "./template.js";

const XLM = TESTNET_CONTRACTS.nativeAsset;
const gAddress = (n: number): string => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));
const edKey = (n: number, keyName?: string): PlanSigner => ({
  ref: ed25519Signer(TESTNET_CONTRACTS.ed25519Verifier, Buffer.alloc(32, n)),
  label: keyName ?? gAddress(n),
  address: gAddress(n),
  ...(keyName ? { keyName } : {}),
});
const delegated = (n: number): PlanSigner => ({
  ref: delegatedSigner(gAddress(n)),
  label: gAddress(n),
  address: gAddress(n),
});
const classicMember = (over: Partial<ClassicMemberPlan> = {}): ClassicMemberPlan => ({
  address: gAddress(50),
  signers: [
    { key: gAddress(51), weight: 1 },
    { key: gAddress(52), weight: 1 },
    { key: gAddress(53), weight: 1 },
  ],
  masterWeight: 0,
  thresholds: { low: 2, medium: 2, high: 2 },
  appliedThreshold: 2,
  reachable: true,
  lines: ["its own keys decide: 2 of 3 weight"],
  findings: [],
  ...over,
});
const classicSigner = (member = classicMember()): PlanSigner => ({
  ref: delegatedSigner(member.address),
  label: member.address,
  address: member.address,
  classic: member,
});
const input = (over: Partial<CreateInput> = {}): CreateInput => ({
  name: "grants",
  network: "testnet",
  signers: [edKey(1, "alice"), edKey(2, "bob"), edKey(3, "carol")],
  tokens: [{ contract: XLM, label: "XLM", decimals: 7, limit: 1000n * 10_000_000n }],
  deployer: { address: gAddress(9), keyName: "deployer" },
  ...over,
});

test("the default plan for three keystore signers: thresholds, rules, limit in token units", () => {
  const plan = buildCreatePlan(input());
  assert.equal(plan.payoutThreshold, 2);
  assert.equal(plan.governanceThreshold, 3);
  assert.deepEqual(
    plan.rules.map((r) => r.name),
    ["governance", "payout XLM"],
  );
  const text = planBody(plan);
  assert.match(text, /payout XLM/);
  assert.match(text, /spending limit 1000 XLM per a day \(17,280 ledgers\)/);
  assert.ok(text.includes(gAddress(1)), "the whole address of a signer is printed");
  assert.ok(text.includes(gAddress(9)), "and the paying account's");
  assert.match(text, /2 of 3 signers must approve/);
});

test("three signers with governance 3 of 3 and only two keys here is a handover, never a silent partial setup", () => {
  const plan = buildCreatePlan(input({ signers: [edKey(1, "alice"), edKey(2, "bob"), edKey(3)] }));
  assert.equal(plan.mode, "handover");
  assert.deepEqual(plan.signing, []);
  assert.ok(plan.findings.some((f) => f.code === "handover" && f.severity === "warning"));
  assert.match(planBody(plan), /NOT SAFE TO FUND/);
  assert.match(planBody(plan), /Mode: HANDOVER/);
  assert.equal(
    plan.steps.some((s) => s.id === "remove-rule-0"),
    false,
  );
  assert.equal(
    plan.steps.some((s) => s.id === "prove"),
    false,
  );
});

test("full mode when the keystore keys meet the governance threshold, in the order given", () => {
  const plan = buildCreatePlan(
    input({
      governanceThreshold: 2,
      signers: [edKey(1, "alice"), edKey(2), edKey(3, "carol")],
    }),
  );
  assert.equal(plan.mode, "full");
  assert.deepEqual(
    plan.signing.map((s) => s.keyName),
    ["alice", "carol"],
  );
  assert.deepEqual(signingKeyNames(plan), ["alice", "carol"]);
  assert.ok(plan.steps.some((s) => s.id === "remove-rule-0"));
  assert.match(planBody(plan), /Mode: FULL/);
});

test("a delegated signer needs a member key; a classic member needs keys that reach its applied threshold", () => {
  const solo = [edKey(1, "alice"), delegated(7)];
  assert.equal(decideMode(solo, 2, []).mode, "handover");
  assert.equal(decideMode(solo, 2, [gAddress(7)]).mode, "full");

  const member = classicMember();
  const team = [edKey(1, "alice"), classicSigner(member)];
  // one of three weight-1 keys does not reach the medium threshold 2
  assert.equal(decideMode(team, 2, [gAddress(51)]).mode, "handover");
  assert.equal(decideMode(team, 2, [gAddress(51), gAddress(52)]).mode, "full");
  assert.deepEqual(memberKeysToSign(member, [gAddress(51), gAddress(52), gAddress(53)]), [
    gAddress(51),
    gAddress(52),
  ]);
  assert.deepEqual(memberKeysToSign(member, [gAddress(51)]), []);
  assert.equal(memberWeight(member, [gAddress(51), gAddress(99)]), 1);
  // the account's own key counts at its master weight when it is not listed among the signers
  const withMaster = classicMember({ masterWeight: 2 });
  assert.equal(memberWeight(withMaster, [gAddress(50)]), 2);
  assert.deepEqual(memberKeysToSign(withMaster, [gAddress(50)]), [gAddress(50)]);
});

test("a classic member's findings are in the plan; a critical one is flagged", () => {
  const member = classicMember({
    reachable: false,
    findings: [
      { code: "member-unreachable", severity: "critical", message: "its keys cannot reach 2" },
    ],
  });
  const plan = buildCreatePlan(
    input({
      signers: [edKey(1, "alice"), edKey(2, "bob"), classicSigner(member)],
      governanceThreshold: 2,
    }),
  );
  assert.equal(plan.critical, true);
  assert.match(renderCreatePlan(plan), /CRITICAL {2}its keys cannot reach 2/);
  assert.match(planBody(plan), /its own keys decide: 2 of 3 weight/);
  assert.match(planBody(plan), /classic multisig, one signer/);
});

test("validation: thresholds above the signers, repeats, a bad limit, no signers, a long label", () => {
  const refuses = (over: Partial<CreateInput>, re: RegExp): void =>
    assert.throws(
      () => buildCreatePlan(input(over)),
      (e) => e instanceof CreateRefused && re.test(e.message),
    );
  refuses({ payoutThreshold: 4 }, /payout threshold is 4 but there are 3 signers/);
  refuses({ governanceThreshold: 4 }, /governance threshold is 4/);
  refuses({ governanceThreshold: 0 }, /not a whole number/);
  refuses({ payoutThreshold: 1.5 }, /not a whole number/);
  refuses({ signers: [] }, /at least one signer/);
  refuses({ signers: [edKey(1, "alice"), edKey(1, "alice")] }, /listed twice/);
  refuses({ signers: [edKey(1, "alice"), edKey(1, "bob")] }, /same key/);
  refuses(
    { tokens: [{ contract: XLM, label: "XLM", decimals: 7, limit: 0n }] },
    /limit must be more than zero/,
  );
  refuses(
    { tokens: [{ contract: XLM, label: "ABCDEFGHIJKLMNOP", decimals: 7, limit: 1n }] },
    /too long/,
  );
  refuses({ tokens: [{ contract: XLM, label: "A B", decimals: 7, limit: 1n }] }, /no spaces/);
  for (const contract of [
    TESTNET_CONTRACTS.thresholdPolicy,
    TESTNET_CONTRACTS.spendingLimitPolicy,
    TESTNET_CONTRACTS.webauthnVerifier,
    TESTNET_CONTRACTS.ed25519Verifier,
  ]) {
    refuses(
      { tokens: [{ contract, label: "XLM", decimals: 7, limit: 1n }] },
      /is a policy or verifier contract, not a token/,
    );
  }
  refuses(
    { tokens: [{ contract: XLM, label: "XLM", decimals: 7, limit: 1n, periodLedgers: 0 }] },
    /period/,
  );
  refuses({ tokens: [] }, /at least one token/);
  // the same token twice is the linter's refusal
  assert.throws(
    () =>
      buildCreatePlan(
        input({
          tokens: [
            { contract: XLM, label: "XLM", decimals: 7, limit: 1n },
            { contract: XLM, label: "XLM2", decimals: 7, limit: 1n },
          ],
        }),
      ),
    TemplateRefused,
  );
});

test("no limit is allowed on purpose and the plan says so in the rule and in a finding", () => {
  const plan = buildCreatePlan(
    input({ tokens: [{ contract: XLM, label: "XLM", decimals: 7, limit: null }] }),
  );
  assert.match(planBody(plan), /NO spending limit/);
  assert.ok(plan.findings.some((f) => f.severity === "warning"));
});

test("periods and token decimals shape the printed limit", () => {
  const plan = buildCreatePlan(
    input({
      tokens: [
        {
          contract: XLM,
          label: "USDC",
          decimals: 6,
          limit: 1_500_000n,
          periodLedgers: PERIOD_WEEK_LEDGERS,
        },
      ],
    }),
  );
  assert.match(planBody(plan), /spending limit 1.5 USDC per a week/);
  assert.equal(PERIOD_DAY_LEDGERS, 17_280);
  const custom = buildCreatePlan(
    input({
      tokens: [{ contract: XLM, label: "XLM", decimals: 7, limit: 5n, periodLedgers: 1000 }],
    }),
  );
  assert.match(planBody(custom), /per 1,000 ledgers \(about 83 minutes\)/);
});

test("a batch contract to be deployed is a placeholder in the plan and a step before the account", () => {
  const plan = buildCreatePlan(input({ batch: { kind: "deploy" } }));
  assert.equal(plan.template.batchContract, NEW_BATCH_CONTRACT);
  assert.equal(plan.steps[0]?.id, "deploy-batch");
  assert.ok(plan.rules.some((r) => r.name === "batch"));
  assert.throws(
    () => createSetupParams(plan, { deployer: Keypair.random(), keys: new Map() }),
    /batch contract has not been deployed/,
  );
  const batch = StrKey.encodeContract(Buffer.alloc(32, 4));
  const p = createSetupParams(buildCreatePlan(input({ governanceThreshold: 2 })), {
    deployer: Keypair.random(),
    keys: new Map(),
    batchContract: batch,
  });
  // not a batch plan: the contract is not added by accident
  assert.equal(p.template.batchContract, batch);
  const existing = buildCreatePlan(input({ batch: { kind: "existing", contract: batch } }));
  assert.equal(existing.template.batchContract, batch);
  assert.match(planBody(existing), new RegExp(batch));
});

test("the setup parameters: handover has the creator alone at threshold 1 and stops after the rules", () => {
  const deployer = Keypair.random();
  const handover = buildCreatePlan(input({ signers: [edKey(1), edKey(2), edKey(3)] }));
  const h = createSetupParams(handover, { deployer, keys: new Map() });
  assert.equal(h.stopAfterRules, true);
  assert.equal(h.bootstrap?.threshold, 1);
  assert.equal(h.bootstrap?.signers.length, 1);
  assert.equal(h.bootstrap?.signers[0]?.kind, "external");
  const full = buildCreatePlan(
    input({ governanceThreshold: 2, signers: [edKey(1, "a"), edKey(2, "b"), edKey(3)] }),
  );
  const f = createSetupParams(full, { deployer, keys: new Map() });
  assert.equal(f.stopAfterRules, undefined);
  assert.equal(f.bootstrap, undefined);
});

test("the plan code is stable for the same plan and changes with anything the plan says", () => {
  const a = buildCreatePlan(input());
  assert.equal(a.token, buildCreatePlan(input()).token);
  assert.match(a.token, /^[0-9a-f]{8}$/);
  assert.notEqual(buildCreatePlan(input({ payoutThreshold: 3 })).token, a.token);
  assert.notEqual(buildCreatePlan(input({ name: "other" })).token, a.token);
  assert.notEqual(
    buildCreatePlan(input({ signers: [edKey(1, "alice"), edKey(2, "bob"), edKey(4, "carol")] }))
      .token,
    a.token,
  );
});

test("the cost: simulated deployments, estimated calls, one line per step, and the total adds up", () => {
  const plan = buildCreatePlan(input({ governanceThreshold: 2, batch: { kind: "deploy" } }));
  const cost = estimateCreateCost(plan, { deploy: 1_500_000n, batchDeploy: 900_000n });
  const rules = plan.rules.length;
  assert.equal(rules, 3);
  const simulated = cost.lines.filter((l) => l.simulated);
  assert.deepEqual(
    simulated.map((l) => l.stroops),
    [900_000n, 1_500_000n],
  );
  const expected =
    900_000n +
    1_500_000n +
    BigInt(rules) * SETUP_FEE_ESTIMATES.addRule +
    SETUP_FEE_ESTIMATES.prove +
    SETUP_FEE_ESTIMATES.removeRule0 +
    SETUP_FEE_ESTIMATES.sharedRentAllowance;
  assert.equal(cost.total, expected);
  assert.ok(cost.lines.every((l) => l.simulated || l.stroops > 0n));
  const text = renderCreatePlan(plan, cost, 10n ** 10n);
  assert.match(text, /ESTIMATED/);
  assert.match(text, /\(estimated\)/);
  assert.match(text, /can spend 1000 XLM/);
});

test("the cost of a handover has no prove or remove call, and more signers cost more per rule", () => {
  const handover = buildCreatePlan(input({ signers: [edKey(1), edKey(2), edKey(3)] }));
  const c = estimateCreateCost(handover, { deploy: 1_000_000n });
  assert.equal(
    c.lines.some((l) => /prove|remove/.test(l.text)),
    false,
  );
  const seven = buildCreatePlan(input({ signers: [1, 2, 3, 4, 5, 6, 7].map((n) => edKey(n)) }));
  const c7 = estimateCreateCost(seven, { deploy: 1_000_000n });
  const rule3 = c.lines.find((l) => /payout XLM/.test(l.text))?.stroops as bigint;
  const rule7 = c7.lines.find((l) => /payout XLM/.test(l.text))?.stroops as bigint;
  assert.equal(rule7 - rule3, 4n * SETUP_FEE_ESTIMATES.perExtraSigner);
});

test("the paying account's spendable balance and the refusal before anything is sent", () => {
  const account = {
    balances: [{ asset_type: "native", balance: "10.0000000", selling_liabilities: "1.0000000" }],
    subentry_count: 2,
    num_sponsoring: 0,
    num_sponsored: 0,
  };
  // reserve (2 + 2) * 0.5 = 2 XLM, offers 1 XLM
  assert.equal(spendableStroops(account), 70_000_000n);
  // the network's own base reserve decides: 1 XLM per entry leaves 10 - 4 - 1 = 5 XLM
  assert.equal(spendableStroops(account, 10_000_000n), 50_000_000n);
  const plan = buildCreatePlan(input());
  const cost = estimateCreateCost(plan, { deploy: 1_000_000n });
  assert.match(fundsProblem(cost, 5_000_000n) ?? "", /nothing was sent/);
  // The total is not enough: a step must offer more than it is finally charged.
  assert.match(fundsProblem(cost, cost.total) ?? "", /needs [\d,.]+ XLM to start it/);
  assert.equal(fundsProblem(cost, cost.needed), undefined);
  assert.equal(spendableStroops({ ...account, balances: [] }), 0n);
});

// ------------------------------------------------------------------ rent at creation

test("the extension is the last step, says its days and what it leaves out, and its days are part of the plan code", () => {
  const plan = buildCreatePlan(input({ governanceThreshold: 2, extendDays: 90 }));
  const last = plan.steps[plan.steps.length - 1];
  assert.equal(last?.id, "extend");
  assert.match(
    last?.text ?? "",
    /to 90 days; the shared policy, verifier and token contracts are not paid for/,
  );
  assert.match(planBody(plan), /to 90 days/);
  // What the confirmation code covers: the horizon the person agreed to.
  const sixty = buildCreatePlan(input({ governanceThreshold: 2, extendDays: 60 }));
  const none = buildCreatePlan(input({ governanceThreshold: 2 }));
  assert.notEqual(plan.token, sixty.token);
  assert.notEqual(plan.token, none.token);
  assert.equal(
    none.steps.some((s) => s.id === "extend"),
    false,
  );
  // A deployed batch contract is the treasury's own and is named.
  const withBatch = buildCreatePlan(input({ extendDays: 90, batch: { kind: "deploy" } }));
  assert.match(withBatch.steps.at(-1)?.text ?? "", /the account, the new batch contract/);
});

test("a rent horizon that is not a number of days above zero is refused before anything is built", () => {
  for (const extendDays of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => buildCreatePlan(input({ extendDays })),
      (e: unknown) =>
        e instanceof CreateRefused &&
        e.problems.some((p) => /rent horizon must be a number of days/.test(p)),
    );
  }
});

test("the cost counts the extension from the entries the plan writes and the days it adds, and says it is an estimate", () => {
  const plan = buildCreatePlan(input({ governanceThreshold: 2, extendDays: 90 }));
  const base = estimateCreateCost(buildCreatePlan(input({ governanceThreshold: 2 })), {
    deploy: 1_000_000n,
  });
  const cost = estimateCreateCost(plan, { deploy: 1_000_000n });
  const line = cost.lines.find((l) => /extend the treasury's own entries to 90 days/.test(l.text));
  const entries = ownEntryEstimate(plan);
  assert.equal(line?.simulated, false);
  assert.equal(
    line?.stroops,
    SETUP_FEE_ESTIMATES.extendFixed + entries * 83n * SETUP_FEE_ESTIMATES.extendPerEntryPerDay,
  );
  assert.equal(cost.total - base.total, line?.stroops);
  // account + 2 rules + 3 signers + 2 per installed policy
  const installs = plan.rules.reduce((n, r) => n + r.policies.length, 0);
  assert.equal(entries, BigInt(1 + plan.rules.length + 3 + 2 * installs));
  // A handover leaves the bootstrap rule's three entries in place; a deployed batch contract is one more.
  const handover = buildCreatePlan(
    input({ signers: [edKey(1), edKey(2), edKey(3)], extendDays: 90 }),
  );
  assert.ok(ownEntryEstimate(handover) > 0n);
  const batch = buildCreatePlan(
    input({ governanceThreshold: 2, extendDays: 90, batch: { kind: "deploy" } }),
  );
  const batchInstalls = batch.rules.reduce((n, r) => n + r.policies.length, 0);
  assert.equal(ownEntryEstimate(batch), BigInt(1 + batch.rules.length + 3 + 2 * batchInstalls + 1));
});

test("two slots that are one key cannot make a threshold that names more than one approval", () => {
  const sameKeyTwice = input({ signers: [edKey(1, "alice"), delegated(1)] });
  assert.throws(
    () => buildCreatePlan(sameKeyTwice),
    (e) =>
      e instanceof CreateRefused &&
      /alice/.test(e.message) &&
      /one person/.test(e.message) &&
      new RegExp(gAddress(1)).test(e.message),
  );
  const classicKey = input({
    signers: [classicSigner(), edKey(52, "mallory")],
  });
  assert.throws(
    () => buildCreatePlan(classicKey),
    (e) => e instanceof CreateRefused && /mallory/.test(e.message) && /one person/.test(e.message),
  );
});

test("a team where one person holds two of four slots says so in the plan", () => {
  const plan = buildCreatePlan(
    input({
      signers: [edKey(1, "alice"), delegated(1), edKey(2, "bob"), edKey(3, "carol")],
      governanceThreshold: 4,
      payoutThreshold: 4,
    }),
  );
  const shared = plan.findings.find((f) => f.code === "signers-share-address");
  assert.equal(shared?.severity, "warning");
  assert.match(shared?.message ?? "", /alice/);
  assert.match(shared?.message ?? "", /3 people/);
  assert.match(
    renderCreatePlan(plan, estimateCreateCost(plan, { deploy: 1n }), 10n ** 9n),
    /one person/,
  );
});

test("a classic member whose master key is off does not share the address of a plain key of the same account", () => {
  const plan = buildCreatePlan(input({ signers: [classicSigner(), edKey(50, "admin"), edKey(2)] }));
  assert.equal(
    plan.findings.some((f) => f.code === "signers-share-address"),
    false,
  );
});

test("the same plan from the same key has the same address salt; any change in the plan is another treasury", () => {
  const plan = buildCreatePlan(input());
  assert.deepEqual(deploySalt(plan), deploySalt(buildCreatePlan(input())));
  assert.notDeepEqual(deploySalt(plan), deploySalt(buildCreatePlan(input({ name: "other" }))));
  assert.notDeepEqual(
    deploySalt(plan),
    deploySalt(buildCreatePlan(input({ deployer: { address: gAddress(8) } }))),
  );
  const params = createSetupParams(plan, { deployer: Keypair.random(), keys: new Map() });
  assert.deepEqual(params.salt, deploySalt(plan));
});

test("the plan does not call an estimate usually lower than the charge: it says it can be either, quotes what one real creation was charged, and the amount to start covers it", () => {
  const plan = buildCreatePlan(input({ governanceThreshold: 2, extendDays: 90 }));
  const entries = ownEntryEstimate(plan);
  // A rate that makes the extension line the size the real creation was charged, estimated a third above it.
  const perEntryPerDay = (4_145_085n - 100_000n) / (entries * 83n);
  const cost = estimateCreateCost(plan, {
    deploy: 1_000_000n,
    extendRate: { perEntryPerDay, fixed: 100_000n },
  });
  const text = renderCreatePlan(plan, cost, 10n ** 10n);
  assert.doesNotMatch(text, /usually lower/);
  assert.match(text, /costs after deployment cannot be simulated/);
  assert.match(text, /can be\s+lower or higher than an estimated line\./);
  assert.match(text, /carries a margin over each step's estimate/);
  assert.doesNotMatch(text, /0\.3884847|0\.3108814/);
  const extension = cost.steps.find((s) => /extend the treasury's own entries/.test(s.text));
  assert.ok(
    (extension?.bid ?? 0n) >= 3_884_847n,
    "the offer for the extension covers what was charged",
  );
  assert.ok(cost.needed >= (extension?.bid ?? 0n));
});

test("on a page the fourth-signer advice and the handover steps put the page's own control first, and the command line keeps its commands", () => {
  const cli = buildCreatePlan(input());
  const cliNote = cli.findings.find((f) => f.code === "three-signers")?.message ?? "";
  assert.match(cliNote, /carried key new backup/);
  const web = buildCreatePlan(input({ deployer: { address: gAddress(9), disposable: true } }));
  const webNote = web.findings.find((f) => f.code === "three-signers")?.message ?? "";
  assert.match(webNote, /Register one more passkey on another device or browser/);
  assert.match(webNote, /Govern page/);
  assert.doesNotMatch(webNote, /carried /);
  const result = { governanceRuleId: 1 } as unknown as Parameters<typeof handoverInstructions>[1];
  const page = handoverInstructions("CACC", result, "grants", "web").join("\n");
  assert.ok(
    page.indexOf("Propose removing rule 0 as the passkey held here") <
      page.indexOf("carried govern remove-rule"),
  );
  assert.match(page, /Or on the command line:/);
  assert.match(
    handoverInstructions("CACC", result, "grants").join("\n"),
    /^HANDOVER[\s\S]*carried govern remove-rule CACC --rule 0 --key NAME/,
  );
});
