import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, Keypair, StrKey, xdr } from "@stellar/stellar-sdk";
import { signEd25519 } from "../accounts/approvals.js";
import { describeProposal } from "../accounts/decode.js";
import type { Effect } from "../accounts/decode-support.js";
import { lintRules } from "../accounts/linter.js";
import { assembleProposal, type SmartCall, type SmartProposal } from "../accounts/proposal.js";
import type { PolicyView, RuleView } from "../accounts/rules.js";
import { signerLabel } from "../accounts/signer-label.js";
import {
  delegatedSigner,
  ed25519Signer,
  type SignerRef,
  signerId,
  signerScVal,
} from "../accounts/signers.js";
import { toHex } from "../bytes.js";
import { TESTNET } from "../network.js";
import { beginChunk, openProposal } from "../proposals/lifecycle.js";
import { addApprovalSession, newProposal, type Proposal } from "../proposals/model.js";
import type { SmartState } from "../proposals/revalidate.js";
import { revalidateProposal } from "../proposals/revalidate.js";
import { inspectProposal } from "../proposals/view.js";
import { address, i128, scStruct, sym, u32, vec, voidVal, xdrString } from "../scval.js";
import { TESTNET_CONTRACTS as C } from "../testnet-contracts.js";
import {
  GovernRefused,
  ledgerAfterDays,
  planSmartGovernance,
  type SmartGovernPlan,
  smartGovernCalls,
} from "./smart.js";
import { impactLines, smartPlanText } from "./smart-text.js";

const raw = (n: number): Uint8Array => new Uint8Array(32).fill(n);
const ACCOUNT = StrKey.encodeContract(raw(1));
const TOKEN = C.nativeAsset;
const PAYEE = StrKey.encodeEd25519PublicKey(raw(9));
const NOW = 1_800_000_000;
const LEDGER = 5_000_000;
const keyOf = (n: number): Keypair => Keypair.fromRawEd25519Seed(Buffer.from(raw(100 + n)));
const person = (n: number): SignerRef => ed25519Signer(C.ed25519Verifier, keyOf(n).rawPublicKey());
const label = (s: SignerRef): string => {
  const id = signerId(s);
  return `key-${id.slice(-4)}`;
};
const thr = (n: number): PolicyView => ({
  address: C.thresholdPolicy,
  kind: "threshold",
  threshold: n,
  policyId: 0,
});
const lim = (n: bigint): PolicyView => ({
  address: C.spendingLimitPolicy,
  kind: "spending-limit",
  limit: n,
  periodLedgers: 17_280,
  policyId: 1,
});
function rule(
  id: number,
  name: string,
  scope: RuleView["scope"],
  who: number[],
  policies: PolicyView[],
  validUntil: number | null = null,
): RuleView {
  return {
    id,
    name,
    scope,
    validUntil,
    signers: who.map(person),
    signerIds: who.map((n) => n),
    policies,
  };
}
const gov = (who = [1, 2, 3], t = 3, until: number | null = null): RuleView =>
  rule(1, "governance", { kind: "call", contract: ACCOUNT }, who, [thr(t)], until);
const pay = (who = [1, 2, 3], t = 2): RuleView =>
  rule(2, "payout XLM", { kind: "call", contract: TOKEN }, who, [thr(t), lim(2_000_000_000n)]);
const state = (rules: RuleView[], over: Partial<SmartState> = {}): SmartState => ({
  ledger: LEDGER,
  wasmHash: C.accountWasmHash,
  rules,
  ...over,
});
const plan = (
  rules: RuleView[],
  ops: Parameters<typeof planSmartGovernance>[0]["ops"],
  extra: Partial<Parameters<typeof planSmartGovernance>[0]> = {},
): SmartGovernPlan =>
  planSmartGovernance({ account: ACCOUNT, state: state(rules), ops, ...extra }, label);
const refusal = (fn: () => unknown): string[] => {
  try {
    fn();
  } catch (e) {
    if (e instanceof GovernRefused) return [...e.reasons];
    throw e;
  }
  assert.fail("expected a refusal");
};
const codes = (p: SmartGovernPlan): string[] => p.findings.map((f) => f.code);

// ---------------------------------------------------------------- ordering and prefix safety

test("add then remove: a replacement is added before the old signer goes, whatever the order given", () => {
  const p = plan(
    [gov([1, 2, 3, 4], 3), pay([1, 2, 3, 4])],
    [
      { kind: "remove-signer", ruleId: 1, signer: person(4) },
      { kind: "add-signer", ruleId: 1, signers: [person(5)] },
    ],
  );
  assert.deepEqual(
    p.steps.map((s) => s.op.kind),
    ["add-signer", "remove-signer"],
  );
  assert.equal(p.reordered, true);
  assert.ok(codes(p).includes("order-changed"));
  // The state between the calls has five signers: nothing that worked stopped.
  assert.equal(p.steps[0]?.rulesAfter.find((r) => r.id === 1)?.signers.length, 5);
  assert.equal(p.after.find((r) => r.id === 1)?.signers.length, 4);
});

test("lower then remove: a threshold that no longer fits is lowered before the signer goes", () => {
  const p = plan(
    [gov([1, 2, 3], 3), pay([1, 2, 3])],
    [
      { kind: "remove-signer", ruleId: 1, signer: person(3) },
      { kind: "set-threshold", ruleId: 1, threshold: 2 },
    ],
  );
  assert.deepEqual(
    p.steps.map((s) => s.op.kind),
    ["set-threshold", "remove-signer"],
  );
  assert.equal(p.steps[0]?.rulesAfter.find((r) => r.id === 1)?.policies[0]?.threshold, 2);
  assert.equal(p.after.find((r) => r.id === 1)?.signers.length, 2);
});

test("raise after add: a threshold is raised only once the new signer is in", () => {
  const p = plan(
    [gov([1, 2, 3], 3), pay([1, 2, 3])],
    [
      { kind: "set-threshold", ruleId: 2, threshold: 4 },
      { kind: "add-signer", ruleId: 2, signers: [person(4)] },
    ],
  );
  assert.deepEqual(
    p.steps.map((s) => s.op.kind),
    ["add-signer", "set-threshold"],
  );
});

test("a raise of the authorizing rule goes after the calls it would otherwise slow down", () => {
  // Raising governance first would make the second call need three approvals instead of two.
  const p = plan(
    [gov([1, 2, 3, 4], 2), pay([1, 2, 3, 4])],
    [
      { kind: "set-threshold", ruleId: 1, threshold: 3 },
      { kind: "remove-signer", ruleId: 2, signer: person(4) },
    ],
  );
  assert.deepEqual(
    p.steps.map((s) => s.op.kind),
    ["remove-signer", "set-threshold"],
  );
});

test("removing a signer that leaves the threshold above the signers is refused with the flag that fixes it", () => {
  const reasons = refusal(() =>
    plan(
      [gov([1, 2, 3], 3), pay([1, 2, 3])],
      [{ kind: "remove-signer", ruleId: 1, signer: person(3) }],
    ),
  );
  assert.ok(reasons.some((r) => /needs 3 approvals but would have only 2 signers/.test(r)));
  assert.ok(reasons.some((r) => /--threshold 1=N/.test(r)));
});

test("a plan every order of which is unsafe is refused", () => {
  const reasons = refusal(() =>
    plan(
      [gov([1, 2, 3], 3), pay([1, 2, 3])],
      [
        { kind: "remove-signer", ruleId: 1, signer: person(2) },
        { kind: "remove-signer", ruleId: 1, signer: person(3) },
      ],
    ),
  );
  assert.ok(reasons.some((r) => /No order of these changes/.test(r)));
});

test("the last signer of a rule cannot be removed, a threshold above the signers is refused, a duplicate is refused", () => {
  assert.ok(
    refusal(() =>
      plan([gov([1], 1), pay([1], 1)], [{ kind: "remove-signer", ruleId: 2, signer: person(1) }]),
    ).some((r) => /last signer/.test(r)),
  );
  assert.ok(
    refusal(() => plan([gov(), pay()], [{ kind: "set-threshold", ruleId: 2, threshold: 4 }])).some(
      (r) => /needs 4 approvals but would have only 3 signers/.test(r),
    ),
  );
  assert.ok(
    refusal(() =>
      plan([gov(), pay()], [{ kind: "add-signer", ruleId: 2, signers: [person(1)] }]),
    ).some((r) => /already a signer/.test(r)),
  );
  assert.ok(
    refusal(() => plan([gov(), pay()], [{ kind: "set-threshold", ruleId: 2, threshold: 0 }])).some(
      (r) => /not a whole number/.test(r),
    ),
  );
  assert.ok(
    refusal(() => plan([gov(), pay()], [{ kind: "set-limit", ruleId: 1, limit: 5n }])).some((r) =>
      /no spending limit to change/.test(r),
    ),
  );
  assert.ok(
    refusal(() =>
      plan([gov(), pay()], [{ kind: "remove-signer", ruleId: 2, signer: person(9) }]),
    ).some((r) => /not a signer/.test(r)),
  );
  assert.ok(
    refusal(() =>
      plan([gov(), pay()], [{ kind: "set-expiry", ruleId: 2, ledger: LEDGER - 1 }]),
    ).some((r) => /would end at once/.test(r)),
  );
});

test("the sixteenth signer of a rule is refused", () => {
  const many = Array.from({ length: 15 }, (_, i) => i + 1);
  assert.ok(
    refusal(() =>
      plan(
        [gov(many.slice(0, 3), 3), pay(many, 8)],
        [{ kind: "add-signer", ruleId: 2, signers: [person(30)] }],
      ),
    ).some((r) => /at most 15/.test(r)),
  );
});

// ---------------------------------------------------------------- lockout and one key from loss

test("removing the only governance rule is a lockout and is refused outright", () => {
  const reasons = refusal(() => plan([gov(), pay()], [{ kind: "remove-rule", ruleId: 1 }]));
  assert.ok(reasons.some((r) => /only rule that can authorize/.test(r)));
});

test("a change that leaves the only governance rule unable to authorize is refused in the step that does it, whether by signers, by threshold or by the last signer", () => {
  const unable = (ops: Parameters<typeof plan>[1]) => refusal(() => plan([gov(), pay()], ops));
  assert.ok(
    unable([
      { kind: "remove-signer", ruleId: 1, signer: person(2) },
      { kind: "remove-signer", ruleId: 1, signer: person(3) },
    ]).some((r) =>
      /could not authorize anything: it needs 3 approvals but would have only 1 signer/.test(r),
    ),
  );
  assert.ok(
    unable([{ kind: "set-threshold", ruleId: 1, threshold: 9 }]).some((r) =>
      /could not authorize anything: it needs 9 approvals but would have only 3 signers/.test(r),
    ),
  );
  assert.ok(
    unable([
      { kind: "remove-signer", ruleId: 1, signer: person(1) },
      { kind: "remove-signer", ruleId: 1, signer: person(2) },
      { kind: "remove-signer", ruleId: 1, signer: person(3) },
    ]).some((r) => /remove the last signer of/.test(r)),
  );
});

test("removing the setup rule under the governance rule is allowed and is what the handover command runs", () => {
  const setup = rule(0, "multisig", { kind: "default" }, [9], [thr(1)]);
  const p = plan([setup, gov(), pay()], [{ kind: "remove-rule", ruleId: 0 }]);
  assert.equal(p.via, 1, "the governance rule authorizes the removal of rule 0");
  assert.equal(
    p.after.some((r) => r.id === 0),
    false,
  );
  assert.equal(smartGovernCalls(p, new Map()).ruleIds[0], 1);
});

test("ending the only governance rule at once-ish is critical, far away is a warning", () => {
  const soon = plan(
    [gov([1, 2, 3, 4], 3), pay()],
    [{ kind: "set-expiry", ruleId: 1, ledger: LEDGER + 100_000 }],
  );
  assert.ok(
    soon.findings.some((f) => f.code === "governance-expiry-soon" && f.severity === "critical"),
  );
  assert.equal(soon.critical, true);
  const far = plan(
    [gov([1, 2, 3, 4], 3), pay()],
    [{ kind: "set-expiry", ruleId: 1, ledger: ledgerAfterDays(LEDGER, 200) }],
  );
  assert.ok(far.findings.some((f) => f.code === "governance-expires" && f.severity === "warning"));
  assert.equal(far.critical, false);
});

test("governance left one key from loss is critical; an unchanged one is not repeated", () => {
  const p = plan(
    [gov([1, 2, 3, 4], 3), pay()],
    [{ kind: "remove-signer", ruleId: 1, signer: person(4) }],
  );
  assert.ok(
    p.findings.some((f) => f.code === "governance-one-key-from-loss" && f.severity === "critical"),
  );
  assert.equal(p.critical, true);
  // An untouched strict governance (3 of 3) stays quiet when only a payout limit changes.
  const quiet = plan(
    [gov([1, 2, 3], 3), pay()],
    [{ kind: "set-limit", ruleId: 2, limit: 1_000_000_000n }],
  );
  assert.ok(!codes(quiet).includes("governance-one-key-from-loss"));
  assert.equal(quiet.critical, false);
  // One signer left is the same.
  const one = plan(
    [gov([1, 2], 1), pay([1, 2], 1)],
    [{ kind: "remove-signer", ruleId: 1, signer: person(2) }],
  );
  assert.ok(codes(one).includes("governance-one-key-from-loss"));
});

test("a signer added without a higher threshold weakens a strict rule and says so", () => {
  const p = plan(
    [gov([1, 2, 3, 4], 3), pay([1, 2, 3], 3)],
    [{ kind: "add-signer", ruleId: 2, signers: [person(4)] }],
  );
  const f = p.findings.find((x) => x.code === "threshold-not-raised");
  assert.ok(f && /--threshold 2=4/.test(f.message));
});

test("a signer decided by unreviewed code is a critical finding", () => {
  const contract = { kind: "delegated", address: StrKey.encodeContract(raw(7)) } as const;
  const p = plan(
    [gov([1, 2, 3, 4], 3), pay()],
    [{ kind: "add-signer", ruleId: 2, signers: [contract] }],
  );
  assert.ok(
    p.findings.some((f) => f.code === "contract-delegate-signer" && f.severity === "critical"),
  );
});

// ---------------------------------------------------------------- the calls decode back to the same change

function chunkOf(call: SmartCall, ruleId: number, nonce: number): SmartProposal {
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({
        address: new Address(ACCOUNT).toScAddress(),
        nonce: xdr.Int64.fromString(String(nonce)),
        signatureExpirationLedger: 6_000_000,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(call.contract).toScAddress(),
          functionName: call.function,
          args: [...call.args],
        }),
      ),
      subInvocations: [],
    }),
  });
  return assembleProposal({
    network: TESTNET,
    account: ACCOUNT,
    wasmHash: C.accountWasmHash,
    call,
    entry,
    ruleIds: [ruleId],
  });
}

/** The account's own struct of a rule, as a stand-in for what get_context_rule returns. */
const structOf = (r: RuleView): xdr.ScVal =>
  scStruct({
    context_type: vec([sym("CallContract"), address(ACCOUNT)]),
    id: u32(r.id),
    name: xdrString(r.name),
    policies: vec(r.policies.map((p) => address(p.address))),
    policy_ids: vec(r.policies.map((p) => u32(p.policyId ?? 0))),
    signer_ids: vec((r.signerIds ?? []).map(u32)),
    signers: vec(r.signers.map(signerScVal)),
    valid_until: r.validUntil === null ? voidVal() : u32(r.validUntil),
  });

const simple = (e: Effect): string => {
  switch (e.kind) {
    case "add-signer":
      return `add-signer ${e.ruleId} ${signerId(e.signer)}`;
    case "remove-signer":
      return `remove-signer ${e.ruleId} ${e.signerRegistryId}`;
    case "set-threshold":
      return `set-threshold ${e.ruleId} ${e.policy} ${e.threshold}`;
    case "set-limit":
      return `set-limit ${e.ruleId} ${e.policy} ${e.limit}`;
    case "set-expiry":
      return `set-expiry ${e.ruleId} ${e.ledger}`;
    case "remove-rule":
      return `remove-rule ${e.ruleId}`;
    default:
      return e.kind;
  }
};

test("every call decodes back to the change that was planned, step by step", () => {
  const rules = [gov([1, 2, 3, 4], 3), pay([1, 2, 3, 4], 2)];
  const p = plan(rules, [
    { kind: "add-signer", ruleId: 2, signers: [person(5), person(6)] },
    { kind: "remove-signer", ruleId: 1, signer: person(4) },
    { kind: "set-threshold", ruleId: 2, threshold: 3 },
    { kind: "set-limit", ruleId: 2, limit: 1_500_000_000n },
    { kind: "set-expiry", ruleId: 2, ledger: ledgerAfterDays(LEDGER, 100) },
    { kind: "set-threshold", ruleId: 1, threshold: 2 },
  ]);
  const { calls, ruleIds } = smartGovernCalls(p, new Map(rules.map((r) => [r.id, structOf(r)])));
  assert.equal(calls.length, p.steps.length);
  assert.ok(ruleIds.every((id) => id === p.via));
  let ahead: readonly RuleView[] = p.before;
  calls.forEach((call, i) => {
    const d = describeProposal(chunkOf(call, p.via, 10 + i), undefined, {
      ledger: LEDGER,
      rules: ahead,
    });
    const step = p.steps[i] as (typeof p.steps)[number];
    assert.deepEqual(
      d.effects.map(simple),
      step.effects.map(simple),
      `step ${i + 1}: ${step.summary}`,
    );
    // The decode of the call shows no critical warning for any of these changes.
    const critical = d.warnings.filter((w) => w.severity === "critical").map((w) => w.code);
    assert.deepEqual(critical, [], `step ${i + 1} ${step.summary}`);
    // None of the product's own changes gives anybody the power to act alone.
    assert.match(
      d.actAlone ?? "",
      /^No change in who can act alone\./,
      `step ${i + 1} ${step.summary}`,
    );
    ahead = step.rulesAfter;
  });
  // The setters go through execute and say so; the signer calls are plain calls on the treasury.
  assert.deepEqual(
    calls.map((c) => c.function),
    p.steps.map((s) =>
      s.op.kind === "add-signer"
        ? "batch_add_signer"
        : s.op.kind === "remove-signer"
          ? "remove_signer"
          : s.op.kind === "set-expiry"
            ? "update_context_rule_valid_until"
            : "execute",
    ),
  );
});

test("a threshold change is one execute call whose rule argument matches the rule as it will be", () => {
  const rules = [gov([1, 2, 3], 3), pay([1, 2, 3], 2)];
  const p = plan(rules, [
    { kind: "add-signer", ruleId: 2, signers: [person(4)] },
    { kind: "set-threshold", ruleId: 2, threshold: 4 },
  ]);
  const { calls } = smartGovernCalls(p, new Map(rules.map((r) => [r.id, structOf(r)])));
  const setter = calls[1] as SmartCall;
  assert.equal(setter.function, "execute");
  const inner = setter.args[2] as xdr.ScVal;
  const struct = (inner.type === "scvVec" ? (inner.vec ?? []) : [])[1] as xdr.ScVal;
  const signers = (struct.type === "scvMap" ? (struct.map ?? []) : []).find(
    (e) => e.key.type === "scvSymbol" && e.key.value.toString() === "signers",
  );
  assert.equal(
    signers?.val.type === "scvVec" ? signers.val.vec?.length : undefined,
    4,
    "the policy is handed the rule with the signer the first call adds",
  );
  // Decoded against the rules after the first call, the argument matches the account's rule: no difference warning.
  const d = describeProposal(chunkOf(setter, p.via, 50), undefined, {
    ledger: LEDGER,
    rules: p.steps[0]?.rulesAfter ?? [],
  });
  assert.ok(!d.warnings.some((w) => w.code === "policy-rule-differs"));
  assert.ok(!d.warnings.some((w) => w.code === "threshold-above-signers"));
  // Decoded against the live rules (before the first call), the same call would be flagged: this is why the view threads the rules.
  const alone = describeProposal(chunkOf(setter, p.via, 51), undefined, {
    ledger: LEDGER,
    rules: p.before,
  });
  assert.ok(alone.warnings.some((w) => w.code === "threshold-above-signers"));
});

test("a policy call made through execute on something else stays a critical power call", () => {
  const call: SmartCall = {
    contract: ACCOUNT,
    function: "execute",
    args: [address(C.thresholdPolicy), sym("uninstall"), vec([u32(2), address(ACCOUNT)])],
  };
  const d = describeProposal(chunkOf(call, 1, 70), undefined, {
    ledger: LEDGER,
    rules: [gov(), pay()],
  });
  assert.ok(
    d.warnings.some((w) => w.code === "execute-moves-any-amount" && w.severity === "critical"),
  );
  const wrongArity: SmartCall = {
    contract: ACCOUNT,
    function: "execute",
    args: [address(C.thresholdPolicy), sym("set_threshold"), vec([u32(2)])],
  };
  const d2 = describeProposal(chunkOf(wrongArity, 1, 71), undefined, {
    ledger: LEDGER,
    rules: [gov(), pay()],
  });
  assert.ok(d2.warnings.some((w) => w.code === "execute-moves-any-amount"));
});

// ---------------------------------------------------------------- impact on open proposals

const payoutCall = (n: number): SmartCall => ({
  contract: TOKEN,
  function: "transfer",
  args: [address(ACCOUNT), address(PAYEE), i128(BigInt(n) * 10_000_000n)],
});

async function openPayout(
  who: number[],
  approvedBy: number[],
  label: string,
  ruleId = 2,
  amount = 5,
): Promise<Proposal> {
  const kp = new Map(who.map((n) => [n, keyOf(n)]));
  let p = openProposal(
    newProposal({
      kind: "smart",
      network: "testnet",
      creator: PAYEE,
      createdAt: NOW,
      chunks: [chunkOf(payoutCall(amount), ruleId, 200 + who.length * 7 + label.length)],
      label,
    }),
    NOW,
  );
  const rules = [gov(who, 3), pay(who, 2)];
  for (const n of approvedBy) {
    const k = kp.get(n) as Keypair;
    p = await addApprovalSession(
      p,
      {
        signer: signerId(person(n)),
        approvals: p.chunks.map((c) => ({
          scheme: "smart" as const,
          approval: signEd25519(c.signable as SmartProposal, k, C.ed25519Verifier),
        })),
      },
      { now: NOW, ledger: LEDGER, rules },
    );
  }
  return p;
}

test("offboarding a signer shows which open proposals lose their approval", async () => {
  const open = await openPayout([1, 2, 3], [1, 3], "June payroll");
  const p = plan(
    [gov([1, 2, 3, 4], 3), pay([1, 2, 3, 4], 2)],
    [{ kind: "remove-signer", ruleId: 2, signer: person(3) }],
    { proposals: [open] },
  );
  const item = p.impact.items[0];
  assert.equal(item?.effect, "loses-approvals", item?.detail);
  assert.match(item?.detail ?? "", /counted 2 before, 1 after/);
  assert.ok(impactLines(p).some((l) => /LOSES APPROVALS/.test(l)));
});

test("removing the rule a proposal is approved under ends it for good", async () => {
  const open = await openPayout([1, 2, 3], [1, 2], "grant");
  const p = plan(
    [
      gov(),
      pay(),
      rule(3, "payout old", { kind: "call", contract: TOKEN }, [1, 2, 3], [thr(2), lim(1n)]),
    ],
    [{ kind: "remove-rule", ruleId: 2 }],
    { proposals: [open] },
  );
  assert.equal(p.impact.items[0]?.effect, "cannot-run");
});

test("a proposal on a rule that has ended is held, and renewing the rule releases it", async () => {
  const open = await openPayout([1, 2, 3], [1, 2], "held grant");
  const ended = { ...pay([1, 2, 3], 2), validUntil: LEDGER - 5 };
  const p = plan([gov(), ended], [{ kind: "set-expiry", ruleId: 2, ledger: null }], {
    proposals: [open],
  });
  assert.equal(p.impact.items[0]?.effect, "released", p.impact.items[0]?.detail);
  assert.match(p.impact.items[0]?.detail ?? "", /ready to run/);
  // Ending a live rule would hold it.
  const live = plan([gov(), pay()], [{ kind: "set-expiry", ruleId: 2, ledger: LEDGER + 5 }], {
    proposals: [open],
  });
  assert.equal(live.impact.items[0]?.effect, "unaffected");
});

const XLM = { symbol: "XLM", decimals: 7 };
/** A payout rule with a spending limit of `limit` XLM, and the room the policy reports for it. */
const limitedState = (limit: bigint, spent: bigint): SmartState =>
  state([gov(), { ...pay(), policies: [thr(2), lim(limit * 10_000_000n)] }], {
    units: { [TOKEN]: XLM },
    headroom: {
      2: {
        limit: limit * 10_000_000n,
        periodLedgers: 17_280,
        spent: spent * 10_000_000n,
        remaining: (limit - spent) * 10_000_000n,
        ledger: LEDGER,
        releases: [],
        source: "policy-history",
      },
    },
  });

test("a changed spending limit is applied before the open payouts are judged against it", async () => {
  const open = await openPayout([1, 2, 3], [1, 2], "80 XLM payout", 2, 80);
  const change = (now: SmartState, limit: bigint) =>
    planSmartGovernance(
      {
        account: ACCOUNT,
        state: now,
        ops: [{ kind: "set-limit", ruleId: 2, limit: limit * 10_000_000n }],
        proposals: [open],
      },
      label,
    );
  // 80 fits a limit of 100 and no longer fits one of 50.
  const lowered = change(limitedState(100n, 0n), 50n);
  assert.equal(lowered.impact.items[0]?.effect, "held", lowered.impact.items[0]?.detail);
  assert.match(lowered.impact.items[0]?.detail ?? "", /whole limit of 50 XLM/);
  const raised = change(limitedState(100n, 0n), 200n);
  assert.equal(raised.impact.items[0]?.effect, "unaffected");
  // Spending already counted in the period stays counted: 60 spent of 100 holds 80 now, a limit of 200 frees it.
  const freed = change(limitedState(100n, 60n), 200n);
  assert.equal(freed.impact.items[0]?.effect, "released", freed.impact.items[0]?.detail);
  // The preview says which limit it applied.
  const text = impactLines(lowered).join("\n");
  assert.match(
    text,
    /rule 2 .*as it would be after this change: 50 XLM per 17280 ledgers \(now 100 XLM\)/,
  );
  // Without the room the policy reports, the open payouts are not judged against the new limit, and it says so.
  const blind = change(state([gov(), pay()]), 50n);
  assert.match(
    impactLines(blind).join("\n"),
    /not read, so open payouts are not judged against the new limit/,
  );
});

test("proposals that are not read are said not to be checked, never reported as unaffected", () => {
  const p = plan([gov(), pay()], [{ kind: "set-limit", ruleId: 2, limit: 1_000_000_000n }], {
    proposalsUnavailable: "the pool did not answer",
  });
  assert.equal(p.impact.items.length, 0);
  assert.match(impactLines(p).join("\n"), /not checked \(the pool did not answer\)/);
});

test("on a page the unread open proposals point to the treasury page's section, on the command line to its command", () => {
  const p = plan([gov(), pay()], [{ kind: "set-limit", ruleId: 2, limit: 1_000_000_000n }], {
    proposalsUnavailable: "the pool did not answer",
  });
  const web = impactLines(p, "web").join("\n");
  assert.match(web, /look at this treasury's Open proposals on its page first/);
  assert.doesNotMatch(web, /carried slots/);
  assert.match(impactLines(p).join("\n"), /run carried slots or look in the pool first/);
  assert.match(smartPlanText(p, { surface: "web" }).join("\n"), /Open proposals on its page/);
});

// ---------------------------------------------------------------- the text and the linter

test("the preview names every call, the rules before and after, the state after the first call and the findings", () => {
  const p = plan(
    [gov([1, 2, 3], 3), pay([1, 2, 3])],
    [
      { kind: "remove-signer", ruleId: 1, signer: person(3) },
      { kind: "set-threshold", ruleId: 1, threshold: 2 },
    ],
  );
  const text = smartPlanText(p, { label, ledger: LEDGER }).join("\n");
  assert.match(text, /2 calls, one transaction each/);
  assert.match(text, /reordered so that every state in between is safe/);
  assert.match(text, /After call 1 alone:/);
  assert.match(text, /needs 3 of 3 approvals {2}->\s+2 of 2 approvals/);
  assert.match(text, /- signer key-/);
  assert.match(text, /Authorized by "governance" \(rule 1\)/);
  assert.match(text, /Findings:/);
  assert.ok(text.includes(ACCOUNT), "the whole treasury address is printed");
});

test("the linter says when a governance rule ends, and when the setup rule is weaker than governance", () => {
  const ctx = { account: ACCOUNT, ledger: LEDGER };
  const ended = lintRules(
    [
      gov([1, 2, 3], 3, LEDGER - 1),
      pay(),
      rule(5, "extra", { kind: "call", contract: ACCOUNT }, [1, 2, 3], [thr(2)]),
    ],
    ctx,
  );
  assert.ok(ended.some((f) => f.code === "governance-ended" && f.severity === "error"));
  const none = lintRules([gov([1, 2, 3], 3, LEDGER + 17_280 * 400), pay()], ctx);
  assert.ok(none.some((f) => f.code === "governance-expires" && f.severity === "warning"));
  assert.ok(!none.some((f) => f.severity === "error" && /governance/.test(f.code)));
  const edge = lintRules([gov([1, 2, 3], 3, LEDGER + 518_400), pay()], ctx);
  assert.ok(edge.some((f) => f.code === "governance-expiry-soon" && f.severity === "error"));
  const justOver = lintRules([gov([1, 2, 3], 3, LEDGER + 518_401), pay()], ctx);
  assert.ok(justOver.some((f) => f.code === "governance-expires"));
  const noLedger = lintRules([gov([1, 2, 3], 3, 100), pay()], { account: ACCOUNT });
  assert.ok(noLedger.some((f) => f.code === "governance-expires" && f.severity === "warning"));

  const setup = rule(0, "multisig", { kind: "default" }, [9], [thr(1)]);
  const handover = lintRules([setup, gov([1, 2, 3], 3), pay()], ctx);
  assert.ok(handover.some((f) => f.code === "bootstrap-rule-weaker" && f.severity === "error"));
  // As full mode leaves it (as strict as governance) it is not flagged; once removed nothing is.
  const strict = rule(0, "multisig", { kind: "default" }, [1, 2, 3], [thr(3)]);
  assert.ok(
    !lintRules([strict, gov([1, 2, 3], 3), pay()], ctx).some(
      (f) => f.code === "bootstrap-rule-weaker",
    ),
  );
  assert.ok(
    !lintRules([gov([1, 2, 3], 3), pay()], ctx).some((f) => f.code === "bootstrap-rule-weaker"),
  );
});

test("the view reads each chunk against the rules the chunks before it leave: the second of lower-then-remove is no lockout", () => {
  const rules = [gov([1, 2, 3], 3), pay([1, 2, 3])];
  const p = plan(rules, [
    { kind: "remove-signer", ruleId: 1, signer: person(3) },
    { kind: "set-threshold", ruleId: 1, threshold: 2 },
  ]);
  const { calls, ruleIds } = smartGovernCalls(p, new Map(rules.map((r) => [r.id, structOf(r)])));
  const proposal = openProposal(
    newProposal({
      kind: "smart",
      network: "testnet",
      creator: PAYEE,
      createdAt: NOW,
      chunks: calls.map((c, i) => chunkOf(c, ruleIds[i] as number, 300 + i)),
    }),
    NOW,
  );
  const view = inspectProposal(proposal, state(rules));
  for (const c of view.chunks) {
    // The one critical warning that remains is the order note, which is about running a chunk early, not about the order given.
    const critical = c.decode.warnings
      .filter((w) => w.severity === "critical" && w.code !== "chunk-order")
      .map((w) => w.code);
    assert.deepEqual(critical, [], `chunk ${c.index + 1}`);
  }
  // Alone against the live rules, the removal would be reported as a lockout.
  const alone = describeProposal(chunkOf(calls[1] as SmartCall, p.via, 399), undefined, {
    ledger: LEDGER,
    rules,
  });
  assert.ok(alone.warnings.some((w) => w.code === "lockout" && w.severity === "critical"));
});

test("a signer that is the same key as one already on the rule is called one person", () => {
  const sameKey = delegatedSigner(keyOf(1).publicKey());
  const alone = plan(
    [gov([1, 2], 2), pay([1, 2], 2)],
    [{ kind: "add-signer", ruleId: 1, signers: [sameKey] }],
  );
  const f = alone.findings.find((x) => x.code === "signers-share-address");
  assert.equal(f?.severity, "critical", "one person alone meets 2 approvals");
  assert.match(f?.message ?? "", /one person/);
  assert.equal(alone.critical, true);

  const fewer = plan(
    [gov([1, 2, 3], 3), pay([1, 2, 3], 2)],
    [{ kind: "add-signer", ruleId: 1, signers: [sameKey] }],
  );
  assert.equal(fewer.findings.find((x) => x.code === "signers-share-address")?.severity, "warning");

  const another = plan(
    [gov([1, 2, 3], 3), pay([1, 2, 3], 2)],
    [{ kind: "add-signer", ruleId: 1, signers: [delegatedSigner(keyOf(7).publicKey())] }],
  );
  assert.equal(codes(another).includes("signers-share-address"), false);
});

test("a threshold change drafted against a rule that has since changed is blocked for good, even when run unattended", () => {
  const rules = [gov([1, 2, 3], 3), pay([1, 2, 3])];
  const p = plan(rules, [{ kind: "set-threshold", ruleId: 1, threshold: 2 }]);
  const { calls, ruleIds } = smartGovernCalls(p, new Map(rules.map((r) => [r.id, structOf(r)])));
  const proposal = openProposal(
    newProposal({
      kind: "smart",
      network: "testnet",
      creator: PAYEE,
      createdAt: NOW,
      chunks: calls.map((c, i) => chunkOf(c, ruleIds[i] as number, 400 + i)),
    }),
    NOW,
  );
  const stale = (r: ReturnType<typeof revalidateProposal>) =>
    r.chunks.flatMap((c) => c.findings).find((f) => f.code === "policy-rule-stale");
  assert.equal(
    stale(revalidateProposal(proposal, state(rules))),
    undefined,
    "as drafted: no finding",
  );

  // Another proposal took a signer off the rule: the struct inside the call still lists three.
  const changed = revalidateProposal(proposal, state([gov([1, 2], 3), pay([1, 2, 3])]));
  const finding = stale(changed);
  assert.equal(finding?.severity, "block");
  assert.equal(finding?.permanent, true);
  assert.match(finding?.message ?? "", /lists 3 signers where the account has 2/);
  assert.match(finding?.message ?? "", /must be made again/);
  assert.equal(changed.ready, false);
  assert.equal(changed.invalid, true);
});

test("a later chunk of a governance proposal is read against the rules when its turn comes, not against today's", () => {
  const rules = [gov([1, 2, 3], 3), pay([1, 2, 3])];
  const p = plan(rules, [
    { kind: "remove-signer", ruleId: 1, signer: person(3) },
    { kind: "set-threshold", ruleId: 1, threshold: 2 },
  ]);
  const { calls, ruleIds } = smartGovernCalls(p, new Map(rules.map((r) => [r.id, structOf(r)])));
  const proposal = openProposal(
    newProposal({
      kind: "smart",
      network: "testnet",
      creator: PAYEE,
      createdAt: NOW,
      chunks: calls.map((c, i) => chunkOf(c, ruleIds[i] as number, 420 + i)),
    }),
    NOW,
  );
  const r = revalidateProposal(proposal, state(rules));
  assert.equal(
    r.chunks.flatMap((c) => c.findings).some((f) => f.code === "policy-rule-stale"),
    false,
  );
});

test("a signer removed from the authorizing rule before the last call is said not to count for the calls after it", () => {
  const rules = [gov([1, 2, 3], 2), pay([1, 2, 3])];
  const p = plan(rules, [
    { kind: "remove-signer", ruleId: 1, signer: person(3) },
    { kind: "set-expiry", ruleId: 2, ledger: LEDGER + 5000 },
  ]);
  const f = p.findings.find((x) => x.code === "authorizer-leaves");
  assert.equal(f?.severity, "info");
  assert.match(f?.message ?? "", /Call 1 removes .* from rule 1.*stops counting for call 2/);
  assert.match(smartPlanText(p).join("\n"), /not checked who will be left/);
  // Removing from a rule that does not authorize the change says nothing.
  const other = plan(rules, [
    { kind: "remove-signer", ruleId: 2, signer: person(3) },
    { kind: "set-expiry", ruleId: 2, ledger: LEDGER + 5000 },
  ]);
  assert.equal(
    other.findings.some((x) => x.code === "authorizer-leaves"),
    false,
  );
});

test("two proposals that each pass alone cannot together lock the treasury: the second is blocked for good when its turn comes", () => {
  const backup = rule(3, "backup", { kind: "call", contract: ACCOUNT }, [1, 2, 3], [thr(3)]);
  const both = [gov(), backup, pay()];
  // Drafted while both governance rules exist: removing the backup is fine.
  const p = plan(both, [{ kind: "remove-rule", ruleId: 3 }]);
  const { calls } = smartGovernCalls(p, new Map(both.map((r) => [r.id, structOf(r)])));
  const proposal = openProposal(
    newProposal({
      kind: "smart",
      network: "testnet",
      creator: PAYEE,
      createdAt: NOW,
      chunks: calls.map((c, i) => chunkOf(c, 3, 500 + i)),
    }),
    NOW,
  );
  const lockout = (r: ReturnType<typeof revalidateProposal>) =>
    r.chunks.flatMap((c) => c.findings).find((f) => f.code === "lockout");
  assert.equal(lockout(revalidateProposal(proposal, state(both))), undefined);
  // The other proposal removed rule 1 first: this one would now remove the last way in.
  const after = revalidateProposal(proposal, state([backup, pay()]));
  const finding = lockout(after);
  assert.equal(finding?.severity, "block");
  assert.equal(finding?.permanent, true);
  assert.match(finding?.message ?? "", /no rule could authorize calls to the treasury itself/);
  assert.equal(after.ready, false);
  assert.equal(after.invalid, true);
});

test("a change that, with an open governance proposal, would leave no rule able to change the treasury says so before anything is made", () => {
  const backup = rule(3, "backup", { kind: "call", contract: ACCOUNT }, [1, 2, 3], [thr(3)]);
  const both = [gov(), backup, pay()];
  const removeBackup = plan(both, [{ kind: "remove-rule", ruleId: 3 }]);
  const { calls } = smartGovernCalls(removeBackup, new Map(both.map((r) => [r.id, structOf(r)])));
  const open = openProposal(
    newProposal({
      kind: "smart",
      network: "testnet",
      creator: PAYEE,
      createdAt: NOW,
      chunks: calls.map((c, i) => chunkOf(c, 3, 600 + i)),
    }),
    NOW,
  );
  const together = plan(both, [{ kind: "remove-rule", ruleId: 1 }], { proposals: [open] });
  const item = together.impact.items[0];
  assert.equal(item?.effect, "cannot-run");
  assert.match(item?.detail ?? "", /Together with this change/);
  const finding = together.findings.find((f) => f.code === "lockout-with-open-proposal");
  assert.equal(finding?.severity, "critical");
  assert.equal(together.critical, true);
  // The same change beside an unrelated open proposal says nothing of the kind.
  const alone = plan(both, [{ kind: "remove-rule", ruleId: 1 }], { proposals: [] });
  assert.equal(codes(alone).includes("lockout-with-open-proposal"), false);
});

// ---------------------------------------------------------------- the order of chunks is not enforced by the chain

function proposalOf(rules: RuleView[], ops: Parameters<typeof planSmartGovernance>[0]["ops"]) {
  const p = plan(rules, ops);
  const { calls, ruleIds } = smartGovernCalls(p, new Map(rules.map((r) => [r.id, structOf(r)])));
  const proposal = openProposal(
    newProposal({
      kind: "smart",
      network: "testnet",
      creator: PAYEE,
      createdAt: NOW,
      chunks: calls.map((c, i) => chunkOf(c, ruleIds[i] as number, 500 + i)),
    }),
    NOW,
  );
  return { p, proposal };
}

const orderWarning = (view: ReturnType<typeof inspectProposal>, chunk: number) =>
  view.chunks[chunk]?.decode.warnings.find((w) => w.code === "chunk-order");

test("a chunk that is only safe after the chunk before it says so on its decode and in the plan, and the chunk before it does not", () => {
  const rules = [gov([1, 2, 3], 3), pay([1, 2, 3])];
  const { p, proposal } = proposalOf(rules, [
    { kind: "remove-signer", ruleId: 1, signer: person(3) },
    { kind: "set-threshold", ruleId: 1, threshold: 2 },
  ]);
  assert.deepEqual(
    p.steps.map((s) => s.op.kind),
    ["set-threshold", "remove-signer"],
  );
  const view = inspectProposal(proposal, state(rules));
  assert.equal(orderWarning(view, 0), undefined);
  const w = orderWarning(view, 1);
  assert.equal(w?.severity, "critical");
  assert.match(w?.message ?? "", /does not enforce the order/);
  assert.match(w?.message ?? "", /run before chunk 1/);
  assert.match(w?.message ?? "", /rule 1 "governance"/);
  // The drafter is told in the preview, on the call that needs the ones before it.
  const f = p.findings.find((x) => x.code === "chunk-order");
  assert.match(f?.message ?? "", /Call 2/);
  assert.equal(p.findings.filter((x) => x.code === "chunk-order").length, 1);
});

test("once the first chunk has run the second is no longer out of order, and a plan whose calls do not depend on each other says nothing", () => {
  const rules = [gov([1, 2, 3], 3), pay([1, 2, 3])];
  const { proposal } = proposalOf(rules, [
    { kind: "remove-signer", ruleId: 1, signer: person(3) },
    { kind: "set-threshold", ruleId: 1, threshold: 2 },
  ]);
  const lowered = [gov([1, 2, 3], 2), pay([1, 2, 3])];
  const afterFirst = {
    ...proposal,
    chunks: proposal.chunks.map((c, i) => (i === 0 ? { ...c, state: "executed" as const } : c)),
  };
  assert.equal(orderWarning(inspectProposal(afterFirst, state(lowered)), 1), undefined);
  const free = proposalOf(rules, [
    { kind: "set-threshold", ruleId: 2, threshold: 3 },
    { kind: "set-expiry", ruleId: 2, ledger: LEDGER + 400_000 },
  ]);
  assert.equal(free.proposal.chunks.length, 2);
  assert.equal(
    free.p.findings.some((x) => x.code === "chunk-order"),
    false,
  );
  const view = inspectProposal(free.proposal, state(rules));
  assert.equal(orderWarning(view, 0), undefined);
  assert.equal(orderWarning(view, 1), undefined);
});

test("a chunk is never sent before the chunks that come first, whoever asks", () => {
  const rules = [gov([1, 2, 3], 3), pay([1, 2, 3])];
  const { proposal } = proposalOf(rules, [
    { kind: "remove-signer", ruleId: 1, signer: person(3) },
    { kind: "set-threshold", ruleId: 1, threshold: 2 },
  ]);
  const ready = { ...proposal, status: "ready" as const };
  assert.throws(
    () => beginChunk(ready, 1, { txHash: "ab".repeat(32), at: NOW, validUntil: NOW + 60 }),
    /Chunks run in order/,
  );
});

test("the preview writes every signer as the authority map does: a passkey by its fingerprint (and the name this browser gave it), a delegated signer by its account, never the stored string", () => {
  const key = new Uint8Array(65 + 16).fill(7);
  key[0] = 0x04;
  const passkey: SignerRef = { kind: "external", verifier: C.webauthnVerifier, keyData: key };
  const delegated: SignerRef = { kind: "delegated", address: keyOf(5).publicKey() };
  const team: RuleView = {
    ...gov([1, 2, 3], 2),
    signers: [passkey, delegated, person(1)],
    signerIds: [0, 1, 2],
  };
  const p = planSmartGovernance(
    {
      account: ACCOUNT,
      state: state([team, pay()]),
      ops: [{ kind: "set-expiry", ruleId: 2, ledger: LEDGER + 5000 }],
    },
    (s) => signerLabel(s),
  );
  const plain = smartPlanText(p).join("\n");
  assert.match(plain, /passkey [0-9a-f]{8}/);
  assert.ok(plain.includes(`account ${keyOf(5).publicKey()}`), "a delegated signer is its account");
  assert.doesNotMatch(plain, /external:|delegated:/, "no stored string reaches the screen");
  const fingerprint = /passkey ([0-9a-f]{8})/.exec(plain)?.[1] as string;
  const named = smartPlanText(p, {
    label: (s) => signerLabel(s, { byKeyData: new Map([[toHex(key), "my laptop"]]) }),
  }).join("\n");
  assert.match(named, new RegExp(`my laptop \\(passkey ${fingerprint}\\)`));
});
