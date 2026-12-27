import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import { TESTNET } from "../network.js";
import { u32, vec, voidVal, xdrString } from "../scval.js";
import { TESTNET_CONTRACTS as C } from "../testnet-contracts.js";
import { describeActAlone } from "./act-alone.js";
import { describeProposal } from "./decode.js";
import { policiesMap, spendingLimitParams, thresholdParams } from "./deploy.js";
import { lintRules } from "./linter.js";
import { assembleProposal, type SmartCall, type SmartProposal } from "./proposal.js";
import { type RuleView, scopeScVal } from "./rules.js";
import { ed25519Signer, type SignerRef, signerScVal } from "./signers.js";

const raw = (n: number): Uint8Array => new Uint8Array(32).fill(n);
const ACCOUNT = StrKey.encodeContract(raw(1));
const OTHER_TOKEN = StrKey.encodeContract(raw(77));
const LEDGER = 4_990_000;
const key = (n: number): SignerRef => ed25519Signer(C.ed25519Verifier, raw(n));
const three = [key(11), key(12), key(13)];

const entryFor = (call: SmartCall): xdr.SorobanAuthorizationEntry =>
  new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({
        address: new Address(ACCOUNT).toScAddress(),
        nonce: xdr.Int64.fromString("7"),
        signatureExpirationLedger: 5_000_000,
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

const proposalFor = (call: SmartCall): SmartProposal =>
  assembleProposal({
    network: TESTNET,
    account: ACCOUNT,
    wasmHash: C.accountWasmHash,
    call,
    entry: entryFor(call),
    ruleIds: [0],
  });

const governance = (n = 3): RuleView => ({
  id: 0,
  name: "governance",
  scope: { kind: "call", contract: ACCOUNT },
  validUntil: null,
  signers: three,
  signerIds: [4, 5, 6],
  policies: [{ address: C.thresholdPolicy, kind: "threshold", threshold: n, policyId: 0 }],
});

const payout = (limit = 100_0000000n): RuleView => ({
  id: 1,
  name: "payout XLM",
  scope: { kind: "call", contract: C.nativeAsset },
  validUntil: null,
  signers: three,
  signerIds: [4, 5, 6],
  policies: [
    { address: C.thresholdPolicy, kind: "threshold", threshold: 2, policyId: 1 },
    {
      address: C.spendingLimitPolicy,
      policyId: 2,
      kind: "spending-limit",
      limit,
      periodLedgers: 17_280,
    },
  ],
});

/** A rule another client adds with `add_context_rule`, decoded against the rules as they stand. */
function adding(
  scope: Parameters<typeof scopeScVal>[0],
  signers: readonly SignerRef[],
  policies: xdr.ScVal,
  rules: readonly RuleView[] = [governance(), payout()],
  name = "tuner",
) {
  return describeProposal(
    proposalFor({
      contract: ACCOUNT,
      function: "add_context_rule",
      args: [
        scopeScVal(scope),
        xdrString(name),
        voidVal(),
        vec(signers.map(signerScVal)),
        policies,
      ],
    }),
    undefined,
    { rules, ledger: LEDGER },
  );
}

const threshold = (n: number) => ({ policy: C.thresholdPolicy, params: thresholdParams(n) });
const limit = (a: bigint) => ({
  policy: C.spendingLimitPolicy,
  params: spendingLimitParams(a, 17_280),
});
const codes = (d: ReturnType<typeof adding>, severity: "critical" | "warning"): string[] =>
  d.warnings.filter((w) => w.severity === severity).map((w) => w.code);

test("a rule scoped to the treasury itself that one signer can use is critical, and the sentence says who can act alone", () => {
  const one = adding({ kind: "call", contract: ACCOUNT }, [key(41)], policiesMap([threshold(1)]));
  assert.ok(
    codes(one, "critical").includes("account-rule-weaker-than-governance"),
    JSON.stringify(one.warnings),
  );
  assert.match(
    one.warnings.find((w) => w.code === "account-rule-weaker-than-governance")?.message ?? "",
    /needs 1 approval, fewer than the 3/,
  );
  assert.doesNotMatch(
    one.warnings.find((w) => w.code === "account-rule-weaker-than-governance")?.message ?? "",
    /rule -1/,
    "a rule the change adds has no number yet and is not shown with one",
  );
  assert.match(
    one.actAlone ?? "",
    /^After this change: .* alone can change rules, signers and policies of the treasury, which also lets it move any token with no limit \(now: nobody alone\)\./,
  );
  // With no policy at all the rule needs every signer: one signer, one approval.
  const bare = adding({ kind: "call", contract: ACCOUNT }, [key(41)], policiesMap([]));
  assert.ok(codes(bare, "critical").includes("account-rule-weaker-than-governance"));
  // A policy nobody can read: what it needs cannot be read.
  const unreadable = adding(
    { kind: "call", contract: ACCOUNT },
    [key(41), key(42)],
    policiesMap([{ policy: StrKey.encodeContract(raw(88)), params: u32(1) }]),
  );
  assert.match(
    unreadable.warnings.find((w) => w.code === "account-rule-weaker-than-governance")?.message ??
      "",
    /what it needs cannot be read/,
  );
  // A second rule on the treasury that asks for as many as governance does is not flagged.
  const equal = adding(
    { kind: "call", contract: ACCOUNT },
    three.map((_, i) => key(50 + i)),
    policiesMap([threshold(3)]),
  );
  assert.equal(
    equal.warnings.find((w) => w.code === "account-rule-weaker-than-governance"),
    undefined,
  );
  // The linter finds the same thing on the planner's side, with the same code.
  const rules = [governance(), { ...governance(1), id: 7, name: "tuner", signers: [key(41)] }];
  assert.ok(
    lintRules(rules, { account: ACCOUNT, ledger: LEDGER }).some(
      (f) => f.code === "account-rule-weaker-than-governance" && f.severity === "error",
    ),
  );
});

test("two rules of different strength on the treasury itself flag only the weaker ones, whatever order they come in", () => {
  const rules = [
    governance(3),
    { ...governance(2), id: 5, name: "second" },
    { ...governance(1), id: 6, name: "third" },
  ];
  const flagged = lintRules(rules, { account: ACCOUNT, ledger: LEDGER })
    .filter((f) => f.code === "account-rule-weaker-than-governance")
    .flatMap((f) => f.ruleIds)
    .sort();
  assert.deepEqual(flagged, [5, 6]);
});

test("a rule without a limit is a warning on the approver's screen when the proposal adds it, and a sound rule says nothing", () => {
  // A new token, one signer, no policy: no limit, and it can approve a spender.
  const free = adding({ kind: "call", contract: OTHER_TOKEN }, [key(41)], policiesMap([]));
  assert.ok(codes(free, "warning").includes("payout-without-limit"), JSON.stringify(free.warnings));
  assert.ok(codes(free, "warning").includes("unlimited-rule-can-approve"));
  // Two of three and still no limit.
  const threeSigners = adding(
    { kind: "call", contract: OTHER_TOKEN },
    [key(41), key(42), key(43)],
    policiesMap([threshold(2)]),
  );
  assert.ok(codes(threeSigners, "warning").includes("payout-without-limit"));
  // The same rule with a limit says neither.
  const sound = adding(
    { kind: "call", contract: OTHER_TOKEN },
    [key(41), key(42), key(43)],
    policiesMap([threshold(2), limit(50_0000000n)]),
    [governance(), payout()],
    "payout TOK",
  );
  assert.equal(
    sound.warnings.find((w) => w.code === "payout-without-limit"),
    undefined,
  );
  assert.equal(
    sound.warnings.find((w) => w.code === "unlimited-rule-can-approve"),
    undefined,
  );
  assert.match(sound.actAlone ?? "", /^No change in who can act alone\./);
  // A rule the treasury already had without a limit is not repeated by an unrelated change.
  const existing = adding(
    { kind: "call", contract: OTHER_TOKEN },
    [key(41), key(42)],
    policiesMap([threshold(2), limit(1n)]),
    [
      governance(),
      payout(),
      {
        id: 3,
        name: "old free rule",
        scope: { kind: "call", contract: StrKey.encodeContract(raw(66)) },
        validUntil: null,
        signers: three,
        signerIds: [4, 5, 6],
        policies: [{ address: C.thresholdPolicy, kind: "threshold", threshold: 2, policyId: 3 }],
      },
    ],
  );
  assert.equal(
    existing.warnings.filter((w) => w.code === "payout-without-limit").length,
    0,
    "the rule it already had is not this proposal's",
  );
});

test("the sentence has one form: no change, a key and what it can do alone, and a change in how many are needed", () => {
  const change = (fn: string, args: xdr.ScVal[], rules: readonly RuleView[]) =>
    describeProposal(proposalFor({ contract: ACCOUNT, function: fn, args }), undefined, {
      rules,
      ledger: LEDGER,
    });
  // Governance from three signers needing 3 to two needing 3: nobody acts alone, nothing changes.
  const lowered = change("remove_signer", [u32(0), u32(6)], [governance(3), payout()]);
  assert.match(lowered.actAlone ?? "", /^No change in who can act alone\./);
  // Governance asking for one approval instead of two: each of its three signers can then act
  // alone on the treasury, and the sentence names them and what they can do, and says nobody could.
  const before = [governance(2), payout()];
  const said = describeActAlone({
    account: ACCOUNT,
    before: { ledger: LEDGER, wasmHash: C.accountWasmHash, rules: before },
    after: [governance(1), payout()],
  });
  assert.match(
    said.text,
    /^After this change: .* alone can change rules, signers and policies of the treasury.*\(now: nobody alone\)\. Changing the treasury's own rules will need 1 signer \(now 2\)\.$/,
  );
  assert.equal(said.changed, true);
  // The reverse reads the other way round.
  const back = describeActAlone({
    account: ACCOUNT,
    before: { ledger: LEDGER, wasmHash: C.accountWasmHash, rules: [governance(1), payout()] },
    after: before,
  });
  assert.match(back.text, /^After this change: nobody can act alone \(now: .* alone can .*\)\./);
});

test("a spending limit change on the reference treasury's shape reads: no change in who can act alone", () => {
  const passkeys = three;
  const rules: RuleView[] = [
    { ...governance(2), signers: passkeys },
    { ...payout(250_1234567n), id: 2, signers: passkeys },
    {
      id: 4,
      name: "rent",
      scope: { kind: "call", contract: C.nativeAsset },
      validUntil: null,
      signers: [],
      signerIds: [],
      policies: [
        {
          address: StrKey.encodeContract(raw(7)),
          kind: "standing-order",
          order: {
            token: C.nativeAsset,
            payee: StrKey.encodeEd25519PublicKey(raw(9)),
            amount: 1_0000000n,
            periodSeconds: 60n,
            payments: 2,
            paymentsLeft: 0,
            nextDue: 0n,
          },
        },
      ],
    },
  ];
  const after = rules.map((r) =>
    r.id === 2
      ? {
          ...r,
          policies: r.policies.map((p) =>
            p.kind === "spending-limit" ? { ...p, limit: 300_0000000n } : p,
          ),
        }
      : r,
  );
  const said = describeActAlone({
    account: ACCOUNT,
    before: { ledger: LEDGER, wasmHash: C.accountWasmHash, rules },
    after,
  });
  assert.equal(said.text, "No change in who can act alone.");
  assert.equal(said.changed, false);
});

test("a rule the product cannot read says so in the sentence instead of being counted", () => {
  const unknown = StrKey.encodeContract(raw(88));
  const odd = adding(
    { kind: "call", contract: OTHER_TOKEN },
    [key(41), key(42)],
    policiesMap([{ policy: unknown, params: u32(1) }]),
  );
  assert.match(odd.actAlone ?? "", /A rule this product cannot read is among the rules/);
});
