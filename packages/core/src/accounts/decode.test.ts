import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import { proposalFromFixture } from "../fixtures.js";
import { TESTNET } from "../network.js";
import { address, i128, scStruct, sym, u32, vec, voidVal, xdrString } from "../scval.js";
import { TESTNET_CONTRACTS as C } from "../testnet-contracts.js";
import { describeProposal, shortWalletValue } from "./decode.js";
import { projectRules } from "./decode-governance.js";
import { amountText } from "./decode-support.js";
import { policiesMap, spendingLimitParams, thresholdParams } from "./deploy.js";
import { assembleProposal, type SmartCall, type SmartProposal } from "./proposal.js";
import { BATCH_WASM_HASHES, PINNED_TESTNET_CONTRACTS } from "./registry.js";
import { type RuleView, scopeScVal } from "./rules.js";
import { ed25519Signer, externalSigner, type SignerRef, signerScVal } from "./signers.js";

const raw = (n: number): Uint8Array => new Uint8Array(32).fill(n);
const ACCOUNT = StrKey.encodeContract(raw(1));
const OTHER = StrKey.encodeContract(raw(2));
const BATCH = StrKey.encodeContract(raw(3));
const PAYEE = StrKey.encodeEd25519PublicKey(raw(9));
const PAYEE_TWO = StrKey.encodeEd25519PublicKey(raw(10));
const HASH = "ab".repeat(32);

const invocation = (call: SmartCall, subs: xdr.SorobanAuthorizedInvocation[] = []) =>
  new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(call.contract).toScAddress(),
        functionName: call.function,
        args: [...call.args],
      }),
    ),
    subInvocations: subs,
  });

/** A proposal assembled the way drafting does, from an unsigned entry (no network needed). */
function proposalFor(
  call: SmartCall,
  subs: SmartCall[] = [],
  ruleIds: number[] = Array<number>(1 + subs.length).fill(1),
): SmartProposal {
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({
        address: new Address(ACCOUNT).toScAddress(),
        nonce: xdr.Int64.fromString("7"),
        signatureExpirationLedger: 5_000_000,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: invocation(
      call,
      subs.map((s) => invocation(s)),
    ),
  });
  return assembleProposal({
    network: TESTNET,
    account: ACCOUNT,
    wasmHash: C.accountWasmHash,
    call,
    entry,
    ruleIds,
  });
}

const accountCall = (fn: string, args: xdr.ScVal[]): SmartCall => ({
  contract: ACCOUNT,
  function: fn,
  args,
});

test("execute on the account is labelled as able to move any amount", () => {
  const p = proposalFor(
    accountCall("execute", [
      address(C.nativeAsset),
      sym("transfer"),
      vec([address(ACCOUNT), address(PAYEE), i128(500_0000000n)]),
    ]),
  );
  const d = describeProposal(p);
  assert.equal(d.hasPower, true);
  const w = d.warnings.find((x) => x.code === "execute-moves-any-amount");
  assert.equal(w?.severity, "critical");
  assert.match(w?.message ?? "", /move any amount from the treasury/);
  assert.match(w?.message ?? "", /transfer/);
  assert.match(d.lines[0]?.text ?? "", /^POWER CALL/);
});

test("upgrade on the account is labelled as replacing the code", () => {
  const p = proposalFor(accountCall("upgrade", [xdr.ScVal.scvBytes(raw(7)), address(PAYEE)]));
  const d = describeProposal(p);
  assert.equal(d.hasPower, true);
  const w = d.warnings.find((x) => x.code === "upgrade-replaces-code");
  assert.equal(w?.severity, "critical");
  assert.match(w?.message ?? "", /Replaces the treasury's code/);
  assert.match(w?.message ?? "", /07070707/);
});

test("ordinary governance calls are named plainly; without the live rules the lockout check says it did not run", () => {
  const add = describeProposal(proposalFor(accountCall("remove_context_rule", [u32(4)])));
  assert.deepEqual(
    add.warnings.map((w) => w.code),
    ["governance-unchecked"],
  );
  assert.equal(add.hasPower, false);
  assert.equal(add.lines[0]?.kind, "governance");
  assert.match(add.lines[0]?.text ?? "", /Remove rule 4/);
  // With the live rules and another governance rule left, the same call is plain.
  const spare: RuleView = { ...payRule, id: 4, name: "spare" };
  const checked = describeProposal(
    proposalFor(accountCall("remove_context_rule", [u32(4)])),
    undefined,
    { rules: [govRule, spare] },
  );
  assert.deepEqual(checked.warnings, []);
  assert.match(checked.lines[0]?.text ?? "", /Remove rule 4 "spare"/);
});

test("a token transfer shows whole units and the muxed id", () => {
  const muxed = StrKey.encodeMed25519PublicKey(
    new Uint8Array([...raw(9), 0, 0, 0, 0, 0, 0, 0x10, 0x92]),
  );
  const d = describeProposal(
    proposalFor({
      contract: C.nativeAsset,
      function: "transfer",
      args: [address(ACCOUNT), new Address(muxed).toScVal(), i128(15_000_000n)],
    }),
  );
  assert.deepEqual(d.warnings, []);
  assert.match(d.lines[0]?.text ?? "", /Send 1\.5 XLM to .*muxed id 4242/);
});

test("a batch payout shows its total and one line per recipient", () => {
  const pay = (n: bigint, to = PAYEE) => scStruct({ to: address(to), amount: i128(n) });
  const root: SmartCall = {
    contract: BATCH,
    function: "batch_transfer",
    args: [
      address(C.nativeAsset),
      address(ACCOUNT),
      vec([pay(10_000_000n), pay(20_000_000n, PAYEE_TWO)]),
    ],
  };
  const transfer = (n: bigint, to = PAYEE): SmartCall => ({
    contract: C.nativeAsset,
    function: "transfer",
    args: [address(ACCOUNT), address(to), i128(n)],
  });
  const d = describeProposal(
    proposalFor(root, [transfer(10_000_000n), transfer(20_000_000n, PAYEE_TWO)]),
    undefined,
    {
      knownBatchWasmHashes: [HASH],
      wasmHashes: { [BATCH]: HASH },
    },
  );
  assert.match(d.lines[0]?.text ?? "", /Batch payout .* 2 payments of XLM, 3 XLM in total/);
  assert.equal(d.lines.length, 3);
  assert.match(d.lines[1]?.text ?? "", /1\. 1 XLM to /);
  assert.match(d.lines[2]?.text ?? "", /2\. 2 XLM to /);
  assert.deepEqual(d.warnings, []);
});

test("an unknown call is flagged for careful reading", () => {
  const d = describeProposal(
    proposalFor({ contract: OTHER, function: "do_thing", args: [u32(1)] }),
  );
  assert.equal(d.warnings[0]?.code, "unrecognized-call");
  assert.equal(d.warnings[0]?.severity, "critical");
});

test("the wallet cross-check shows the value Varial displays, recorded from a real approval", () => {
  const { proposal } = proposalFromFixture("varial-test-b.json");
  const d = describeProposal(proposal);
  // Test run on testnet: Varial showed signature_payload 0x0da13d44... while our digest fingerprint was 8227 8097 ...
  const varial = d.walletChecks.find((w) => w.wallet === "varial");
  assert.equal(
    varial?.fields.find((f) => f.name === "signature_payload")?.value,
    "0x0da13d441bb6df3fb9b5b25f43933be6ef84efa7081e2e18063bb3b46a9fce44",
  );
  assert.equal(varial?.fields.find((f) => f.name === "context_rule_ids")?.value, "[0]");
  assert.match(
    varial?.shows ?? "",
    /Varial will show signature_payload 0x0da1 3d44 \.\.\. 6a9f ce44/,
  );
  assert.match(varial?.shows ?? "", /check it matches/);
  assert.equal(d.fingerprint, "8227 8097 c544 1441");
  const passkey = d.walletChecks.find((w) => w.wallet === "passkey");
  assert.match(passkey?.shows ?? "", /8227 8097 c544 1441/);
  assert.notEqual(
    varial?.fields[2]?.value,
    passkey?.fields[0]?.value,
    "the two values are different things",
  );
  assert.equal(
    shortWalletValue("0da13d441bb6df3fb9b5b25f43933be6ef84efa7081e2e18063bb3b46a9fce44"),
    "0x0da1 3d44 ... 6a9f ce44",
  );
});

const sixKeys = [11, 12, 13].map((n) => ed25519Signer(C.ed25519Verifier, raw(n)));
/** The rule struct a policy setter takes as an argument: written by whoever drafts the call. */
const ruleArg = (f: { id: number; name: string; signers?: SignerRef[]; policies?: string[] }) =>
  scStruct({
    id: u32(f.id),
    name: xdrString(f.name),
    ...(f.signers ? { signers: vec(f.signers.map(signerScVal)) } : {}),
    ...(f.policies ? { policies: vec(f.policies.map(address)) } : {}),
  });
const govRule: RuleView = {
  id: 0,
  name: "governance",
  scope: { kind: "call", contract: ACCOUNT },
  validUntil: null,
  signers: sixKeys,
  signerIds: [4, 5, 6],
  policies: [{ address: C.thresholdPolicy, kind: "threshold", threshold: 3, policyId: 0 }],
};
const payRule: RuleView = {
  id: 1,
  name: "payout XLM",
  scope: { kind: "call", contract: C.nativeAsset },
  validUntil: null,
  signers: sixKeys,
  signerIds: [4, 5, 6],
  policies: [
    { address: C.thresholdPolicy, kind: "threshold", threshold: 2, policyId: 1 },
    {
      address: C.spendingLimitPolicy,
      policyId: 2,
      kind: "spending-limit",
      limit: 100_0000000n,
      periodLedgers: 17_280,
    },
  ],
};

test("governance changes name the signer, the rule, and the threshold they touch", () => {
  const ctx = { rules: [govRule, payRule] };
  const removed = describeProposal(
    proposalFor(accountCall("remove_signer", [u32(0), u32(5)])),
    undefined,
    ctx,
  );
  // The whole key is shown, not an abbreviation of it.
  assert.match(
    removed.lines[0]?.text ?? "",
    new RegExp(`Remove signer number 5 \\(Ed25519 key ${"0c".repeat(32)}\\)`),
  );
  assert.match(removed.lines[0]?.text ?? "", /rule 0 "governance"/);
  const added = describeProposal(
    proposalFor(accountCall("add_signer", [u32(1), vec([sym("Delegated"), address(PAYEE)])])),
    undefined,
    ctx,
  );
  assert.match(
    added.lines[0]?.text ?? "",
    new RegExp(`Add signer account ${PAYEE} to rule 1 "payout XLM"`),
  );
  const threshold = describeProposal(
    proposalFor({
      contract: C.thresholdPolicy,
      function: "set_threshold",
      args: [u32(3), ruleArg({ id: 1, name: "payout XLM" }), address(ACCOUNT)],
    }),
    undefined,
    ctx,
  );
  assert.equal(threshold.warnings.length, 0);
  assert.equal(threshold.lines[0]?.kind, "governance");
  assert.match(
    threshold.lines[0]?.text ?? "",
    /Change the approvals needed by rule 1 "payout XLM" to 3/,
  );
  const limit = describeProposal(
    proposalFor({
      contract: C.spendingLimitPolicy,
      function: "set_spending_limit",
      args: [i128(5_0000000n), ruleArg({ id: 1, name: "payout XLM" }), address(ACCOUNT)],
    }),
    undefined,
    ctx,
  );
  assert.match(
    limit.lines[0]?.text ?? "",
    /Change the spending limit of rule 1 "payout XLM" to 5 XLM per period/,
  );
});

test("the decode states the rule, the expiry in time, and the spending headroom", () => {
  const p = proposalFor({
    contract: C.nativeAsset,
    function: "transfer",
    args: [address(ACCOUNT), address(PAYEE), i128(40_0000000n)],
  });
  const room = (remaining: bigint) => ({
    limit: 100_0000000n,
    periodLedgers: 17_280,
    spent: 100_0000000n - remaining,
    remaining,
    ledger: 4_990_000,
    releases: [],
    source: "policy-history" as const,
  });
  const fits = describeProposal(p, undefined, {
    ledger: 4_990_000,
    rules: [govRule, payRule],
    headroom: { 1: room(100_0000000n) },
  });
  assert.match(
    fits.rules[0]?.text ?? "",
    /Rule 1 "payout XLM" needs 2 of 3 approvals and has a spending limit/,
  );
  assert.match(
    fits.expiry.text,
    /Expires at ledger 5000000, about 13\.9 hours from now \(10000 ledgers/,
  );
  assert.match(
    fits.headroom[0]?.text ?? "",
    /100 XLM per 17280 ledgers; 100 XLM is free now and this proposal uses 40 XLM. It fits\./,
  );
  assert.equal(fits.warnings.length, 0);
  const over = describeProposal(p, undefined, {
    ledger: 4_990_000,
    rules: [govRule, payRule],
    headroom: { 1: room(10_0000000n) },
  });
  assert.equal(over.headroom[0]?.fits, false);
  assert.equal(
    over.warnings.find((w) => w.code === "exceeds-spending-limit")?.severity,
    "critical",
  );
  const noLive = describeProposal(p);
  assert.match(noLive.expiry.text, /Approvals stop working after ledger 5000000/);
  const expired = describeProposal(p, undefined, { ledger: 5_000_001 });
  assert.match(expired.expiry.text, /^Expired/);
});

test("a batch payout warns about contract recipients and about a payment list that differs from the tree", () => {
  const pay = (to: string, n: bigint) => scStruct({ to: address(to), amount: i128(n) });
  const root = (list: xdr.ScVal): SmartCall => ({
    contract: BATCH,
    function: "batch_transfer",
    args: [address(C.nativeAsset), address(ACCOUNT), vec([list])],
  });
  const transfer = (to: string, n: bigint): SmartCall => ({
    contract: C.nativeAsset,
    function: "transfer",
    args: [address(ACCOUNT), address(to), i128(n)],
  });
  const contractPayee = StrKey.encodeContract(raw(8));
  const ok = describeProposal(
    proposalFor(root(pay(contractPayee, 5_000_000n)), [transfer(contractPayee, 5_000_000n)]),
  );
  assert.equal(ok.warnings.find((w) => w.code === "payment-to-contract")?.severity, "warning");
  assert.equal(
    ok.warnings.find((w) => w.code === "batch-mismatch"),
    undefined,
  );
  const lie = describeProposal(
    proposalFor(root(pay(PAYEE, 5_000_000n)), [transfer(PAYEE, 6_000_000n)]),
  );
  assert.equal(lie.warnings.find((w) => w.code === "batch-mismatch")?.severity, "critical");
  const selfPay = describeProposal(
    proposalFor(root(pay(ACCOUNT, 5_000_000n)), [transfer(ACCOUNT, 5_000_000n)]),
  );
  assert.equal(
    selfPay.warnings.find((w) => w.code === "payment-destination")?.severity,
    "critical",
  );
});

test("the structured lines carry full addresses and keys next to the short text", () => {
  const d = describeProposal(
    proposalFor({
      contract: C.nativeAsset,
      function: "transfer",
      args: [address(ACCOUNT), address(PAYEE), i128(15_000_000n)],
    }),
  );
  const values = d.lines[0]?.values ?? [];
  assert.equal(values.find((v) => v.role === "payee")?.full, PAYEE);
  assert.equal(values.find((v) => v.role === "token")?.full, C.nativeAsset);
  assert.ok((d.lines[0]?.text ?? "").includes(PAYEE), "the text names the whole address");
  assert.doesNotMatch(d.lines[0]?.text ?? "", /\.\.\./);
  const passkeyBytes = Uint8Array.from({ length: 65 }, (_, i) => i + 1);
  const added = describeProposal(
    proposalFor(
      accountCall("batch_add_signer", [
        u32(1),
        vec([
          signerScVal(ed25519Signer(C.ed25519Verifier, raw(0x21))),
          signerScVal(externalSigner(C.webauthnVerifier, passkeyBytes)),
          signerScVal({ kind: "delegated", address: PAYEE }),
        ]),
      ]),
    ),
  );
  const signers = added.lines[0]?.values ?? [];
  assert.equal(signers[0]?.full, "21".repeat(32));
  assert.equal(signers[1]?.full, Buffer.from(passkeyBytes).toString("hex"));
  assert.equal(signers[1]?.label, "passkey");
  assert.equal(signers[2]?.full, PAYEE);
  assert.match(added.lines[0]?.text ?? "", new RegExp(`passkey ${signers[1]?.full}`));
});

test("a power call keeps every argument, however long", () => {
  const long = "x".repeat(400);
  const d = describeProposal(
    proposalFor(
      accountCall("execute", [address(OTHER), sym("do_it"), vec([xdrString(long), u32(7)])]),
    ),
  );
  const w = d.warnings.find((x) => x.code === "execute-moves-any-amount");
  assert.ok((w?.message ?? "").includes(long));
  assert.ok((w?.message ?? "").includes("7"));
});

test("a new rule shows its scope, signers, policy parameters and expiry, and flags a default rule without a policy", () => {
  const signers = [
    ed25519Signer(C.ed25519Verifier, raw(0x31)),
    { kind: "delegated" as const, address: PAYEE },
  ];
  const add = (
    scope: Parameters<typeof scopeScVal>[0],
    validUntil: xdr.ScVal,
    policies: xdr.ScVal,
  ) =>
    describeProposal(
      proposalFor(
        accountCall("add_context_rule", [
          scopeScVal(scope),
          xdrString("spender"),
          validUntil,
          vec(signers.map(signerScVal)),
          policies,
        ]),
      ),
      undefined,
      { ledger: 4_990_000 },
    );
  const limited = add(
    { kind: "call", contract: C.nativeAsset },
    u32(5_000_000),
    policiesMap([
      { policy: C.thresholdPolicy, params: thresholdParams(2) },
      { policy: C.spendingLimitPolicy, params: spendingLimitParams(100_0000000n, 17_280) },
    ]),
  );
  const text = limited.lines.map((l) => l.text).join("\n");
  assert.match(
    text,
    /named "spender"\. Scope: only calls to the token XLM \(contract C[A-Z2-7]{55}\); valid until/,
  );
  assert.match(text, /valid until ledger 5000000 \(about 13\.9 hours from now\)/);
  assert.ok(text.includes(`Ed25519 key ${"31".repeat(32)}`));
  assert.ok(text.includes(`account ${PAYEE}`));
  assert.match(text, /approval threshold .*2 approvals needed/);
  assert.match(
    text,
    /spending limit .*at most 100 XLM per period of 17280 ledgers \(about 24\.0 hours\)/,
  );
  assert.equal(limited.warnings.length, 0);
  const bare = add({ kind: "default" }, voidVal(), policiesMap([]));
  assert.match(bare.lines.map((l) => l.text).join("\n"), /no expiry/);
  assert.equal(
    bare.warnings.find((w) => w.code === "default-rule-without-policy")?.severity,
    "critical",
  );
  assert.match(
    bare.warnings.find((w) => w.code === "default-rule-without-policy")?.message ?? "",
    /can authorize any call/,
  );
  const guarded = add(
    { kind: "default" },
    voidVal(),
    policiesMap([{ policy: C.thresholdPolicy, params: thresholdParams(2) }]),
  );
  assert.equal(
    guarded.warnings.find((w) => w.code === "default-rule-without-policy"),
    undefined,
  );
});

test("add_policy shows its install parameters", () => {
  const d = describeProposal(
    proposalFor(
      accountCall("add_policy", [
        u32(1),
        address(C.spendingLimitPolicy),
        spendingLimitParams(5_0000000n, 100),
      ]),
    ),
    undefined,
    { rules: [payRule] },
  );
  assert.match(
    d.lines[0]?.text ?? "",
    /Add spending limit .* to rule 1 "payout XLM": at most 5 XLM per period of 100 ledgers/,
  );
  const t = describeProposal(
    proposalFor(
      accountCall("add_policy", [u32(0), address(C.thresholdPolicy), thresholdParams(3)]),
    ),
  );
  assert.match(t.lines[0]?.text ?? "", /3 approvals needed/);
});

test("a batch whose transfers run on another token than the declared one is critical, and an unverified batch contract is flagged", () => {
  const pay = scStruct({ to: address(PAYEE), amount: i128(5_000_000n) });
  const root: SmartCall = {
    contract: BATCH,
    function: "batch_transfer",
    args: [address(C.nativeAsset), address(ACCOUNT), vec([pay])],
  };
  const child = (contract: string): SmartCall => ({
    contract,
    function: "transfer",
    args: [address(ACCOUNT), address(PAYEE), i128(5_000_000n)],
  });
  const wrongToken = describeProposal(proposalFor(root, [child(OTHER)]));
  assert.equal(
    wrongToken.warnings.find((w) => w.code === "batch-token-mismatch")?.severity,
    "critical",
  );
  assert.equal(
    wrongToken.warnings.find((w) => w.code === "unverified-batch-contract")?.severity,
    "critical",
  );
  const unverified = describeProposal(proposalFor(root, [child(C.nativeAsset)]));
  assert.equal(
    unverified.warnings.find((w) => w.code === "unverified-batch-contract")?.severity,
    "warning",
  );
  const verified = describeProposal(proposalFor(root, [child(C.nativeAsset)]), undefined, {
    knownBatchWasmHashes: [HASH],
    wasmHashes: { [BATCH]: HASH },
  });
  assert.deepEqual(verified.warnings, []);
  const other = describeProposal(proposalFor(root, [child(C.nativeAsset)]), undefined, {
    knownBatchWasmHashes: [HASH],
    wasmHashes: { [BATCH]: "cd".repeat(32) },
  });
  assert.equal(
    other.warnings.find((w) => w.code === "unverified-batch-contract")?.severity,
    "critical",
  );
});

test("a token approve or transfer_from is critical and says the spending limit does not apply", () => {
  const approve = describeProposal(
    proposalFor({
      contract: C.nativeAsset,
      function: "approve",
      args: [address(ACCOUNT), address(PAYEE), i128(400_0000000n), u32(5_000_000)],
    }),
    undefined,
    { ledger: 4_990_000 },
  );
  assert.equal(approve.hasPower, true);
  const w = approve.warnings.find((x) => x.code === "token-approve-bypasses-limit");
  assert.equal(w?.severity, "critical");
  assert.ok((w?.message ?? "").includes(PAYEE), "the full spender address");
  assert.match(
    w?.message ?? "",
    /move up to 400 XLM from the treasury later, with no spending limit applied/,
  );
  assert.match(w?.message ?? "", /Only approve this if you intend to grant that power/);
  assert.match(w?.message ?? "", /ledger 5000000/);
  assert.match(w?.message ?? "", /refused under a rule that has a spending limit.*Default rule/);
  assert.equal(approve.lines[0]?.values?.find((v) => v.role === "spender")?.full, PAYEE);
  const pull = describeProposal(
    proposalFor({
      contract: C.nativeAsset,
      function: "transfer_from",
      args: [address(PAYEE), address(ACCOUNT), address(PAYEE_TWO), i128(300_0000000n)],
    }),
  );
  assert.equal(
    pull.warnings.find((x) => x.code === "token-transfer-from-bypasses-limit")?.severity,
    "critical",
  );
});

test("a transfer on an unknown token is not presented as a payout of a known token", () => {
  const d = describeProposal(
    proposalFor({
      contract: OTHER,
      function: "transfer",
      args: [address(PAYEE_TWO), address(PAYEE), i128(5n)],
    }),
  );
  assert.notEqual(d.lines[0]?.kind, "payout");
  assert.match(d.lines[0]?.text ?? "", /unknown token contract/);
  assert.ok(d.warnings.some((w) => w.code === "unknown-token-transfer"));
  const from = d.warnings.find((w) => w.code === "transfer-not-from-treasury");
  assert.ok((from?.message ?? "").includes(PAYEE_TWO));
});

// ---------------------------------------------------------------- the signer's screen

const chainRules = { rules: [govRule, payRule], ledger: 4_990_000 };
const sixSigners = [11, 12, 13, 14, 15, 16].map((n) => ed25519Signer(C.ed25519Verifier, raw(n)));
const warn = (d: ReturnType<typeof describeProposal>, code: string) =>
  d.warnings.find((w) => w.code === code);

test("set_threshold shows the account's own rule, and a made-up signer list cannot hide a threshold above the real count", () => {
  // The call carries a rule named "treasurer" with six signers, so a
  // threshold of 5 passes the policy's own check, while the real rule has three signers.
  const call = (name: string, threshold: number) =>
    proposalFor({
      contract: C.thresholdPolicy,
      function: "set_threshold",
      args: [
        u32(threshold),
        ruleArg({ id: 1, name, signers: sixSigners, policies: [C.thresholdPolicy] }),
        address(ACCOUNT),
      ],
    });
  const d = describeProposal(call("treasurer", 5), undefined, chainRules);
  assert.match(d.lines[0]?.text ?? "", /rule 1 "payout XLM" to 5/);
  assert.doesNotMatch(d.lines[0]?.text ?? "", /treasurer/);
  const above = warn(d, "threshold-above-signers");
  assert.equal(above?.severity, "critical");
  assert.match(above?.message ?? "", /above the rule's real signer count/);
  assert.match(above?.message ?? "", /has 3 signers and the call asks for 5/);
  const differs = warn(d, "policy-rule-differs");
  assert.equal(differs?.severity, "critical");
  assert.match(differs?.message ?? "", /named "treasurer" where the account names it "payout XLM"/);
  assert.match(differs?.message ?? "", /lists 6 signers where the account has 3/);
  // A threshold the real rule can meet is not critical, but the made-up rule is still said out loud.
  const fine = describeProposal(call("treasurer", 3), undefined, chainRules);
  assert.equal(warn(fine, "threshold-above-signers"), undefined);
  assert.ok(warn(fine, "policy-rule-differs"));
  // Without the live rules the name is not confirmed, and the screen says so.
  const blind = describeProposal(call("treasurer", 5));
  assert.match(
    blind.lines[0]?.text ?? "",
    /the call calls it "treasurer"; the treasury's own rules were not read here/,
  );
  assert.ok(warn(blind, "rule-argument-unchecked"));
  // A rule the account does not have is named as such.
  const none = describeProposal(call("treasurer", 2), undefined, { rules: [govRule] });
  assert.ok(warn(none, "rule-argument-unknown"));
});

test("a policy call that changes another account's settings is flagged", () => {
  const d = describeProposal(
    proposalFor({
      contract: C.thresholdPolicy,
      function: "set_threshold",
      args: [u32(2), ruleArg({ id: 1, name: "payout XLM" }), address(OTHER)],
    }),
    undefined,
    chainRules,
  );
  assert.ok(warn(d, "policy-call-other-account"));
});

test("removals say which policy, which signer and which rule they remove", () => {
  const policy = describeProposal(
    proposalFor(accountCall("remove_policy", [u32(1), u32(2)])),
    undefined,
    chainRules,
  );
  assert.match(
    policy.lines[0]?.text ?? "",
    new RegExp(
      `Remove the spending limit at ${C.spendingLimitPolicy} \\(policy number 2\\) from rule 1 "payout XLM"`,
    ),
  );
  assert.equal(policy.lines[0]?.values?.[0]?.full, C.spendingLimitPolicy);
  assert.ok(warn(policy, "removes-spending-limit"));
  const wrong = describeProposal(
    proposalFor(accountCall("remove_policy", [u32(1), u32(9)])),
    undefined,
    chainRules,
  );
  assert.ok(warn(wrong, "policy-not-found"));
  const rule = describeProposal(
    proposalFor(accountCall("remove_context_rule", [u32(1)])),
    undefined,
    chainRules,
  );
  assert.match(rule.lines[0]?.text ?? "", /Remove rule 1 "payout XLM"/);
  assert.deepEqual(rule.warnings, []);
});

test("removing the last governance rule is a critical lockout, and adding its replacement in the same proposal is not", () => {
  const last = describeProposal(
    proposalFor(accountCall("remove_context_rule", [u32(0)])),
    undefined,
    chainRules,
  );
  const lock = warn(last, "lockout");
  assert.equal(lock?.severity, "critical");
  assert.match(lock?.message ?? "", /rule 0 "governance": it is removed/);
  const replacement = accountCall("add_context_rule", [
    scopeScVal({ kind: "call", contract: ACCOUNT }),
    xdrString("governance 2"),
    voidVal(),
    vec(sixKeys.map(signerScVal)),
    policiesMap([{ policy: C.thresholdPolicy, params: thresholdParams(3) }]),
  ]);
  const swapped = describeProposal(
    proposalFor(replacement, [accountCall("remove_context_rule", [u32(0)])]),
    undefined,
    chainRules,
  );
  assert.equal(warn(swapped, "lockout"), undefined);
});

test("a change that leaves a rule no set of signers can satisfy is critical", () => {
  // The governance rule needs 3 of 3: removing one signer makes it unsatisfiable.
  const d = describeProposal(
    proposalFor(accountCall("remove_signer", [u32(0), u32(5)])),
    undefined,
    chainRules,
  );
  const lock = warn(d, "lockout");
  assert.equal(lock?.severity, "critical");
  assert.match(lock?.message ?? "", /needs 3 approvals but would have only 2 signers/);
  // The payout rule needs 2 of 3: two removals leave one signer.
  const two = describeProposal(
    proposalFor(accountCall("remove_signer", [u32(1), u32(4)]), [
      accountCall("remove_signer", [u32(1), u32(5)]),
    ]),
    undefined,
    chainRules,
  );
  const unreachable = warn(two, "rule-unreachable");
  assert.equal(unreachable?.severity, "critical");
  assert.match(unreachable?.message ?? "", /rule 1 "payout XLM" would stop working/);
  // One removal leaves the payout rule satisfiable: nothing to report.
  const one = describeProposal(
    proposalFor(accountCall("remove_signer", [u32(1), u32(4)])),
    undefined,
    chainRules,
  );
  assert.deepEqual(one.warnings, []);
});

test("an expiry on the last governance rule is a lockout that is only a matter of time", () => {
  const set = describeProposal(
    proposalFor(accountCall("update_context_rule_valid_until", [u32(0), u32(5_000_000)])),
    undefined,
    chainRules,
  );
  assert.match(warn(set, "lockout")?.message ?? "", /expires \(the last at ledger 5000000\)/);
  const past = describeProposal(
    proposalFor(accountCall("update_context_rule_valid_until", [u32(0), u32(4_000_000)])),
    undefined,
    chainRules,
  );
  assert.match(
    warn(past, "lockout")?.message ?? "",
    /rule 0 "governance": it expired at ledger 4000000/,
  );
  const payout = describeProposal(
    proposalFor(accountCall("update_context_rule_valid_until", [u32(1), u32(5_000_000)])),
    undefined,
    chainRules,
  );
  assert.equal(warn(payout, "lockout"), undefined);
});

test("a signer behind an unreviewed verifier or a contract delegate is flagged, critically when governance adds it", () => {
  const stranger = externalSigner(OTHER, raw(0x44));
  const add = (signer: xdr.ScVal) =>
    describeProposal(
      proposalFor(accountCall("add_signer", [u32(1), signer])),
      undefined,
      chainRules,
    );
  const unknown = add(signerScVal(stranger));
  assert.equal(warn(unknown, "unknown-verifier-signer")?.severity, "critical");
  assert.match(warn(unknown, "unknown-verifier-signer")?.message ?? "", new RegExp(OTHER));
  const contract = add(signerScVal({ kind: "delegated", address: BATCH }));
  assert.equal(warn(contract, "contract-delegate-signer")?.severity, "critical");
  // Reviewed shapes are plain: a pinned verifier and a G account.
  assert.deepEqual(add(signerScVal(ed25519Signer(C.ed25519Verifier, raw(0x45)))).warnings, []);
  assert.deepEqual(add(signerScVal({ kind: "delegated", address: PAYEE })).warnings, []);
  // The same signer inside a new rule, and inside a batch add.
  const inRule = describeProposal(
    proposalFor(
      accountCall("add_context_rule", [
        scopeScVal({ kind: "call", contract: C.nativeAsset }),
        xdrString("odd"),
        voidVal(),
        vec([signerScVal(stranger)]),
        policiesMap([{ policy: C.thresholdPolicy, params: thresholdParams(1) }]),
      ]),
    ),
  );
  assert.ok(warn(inRule, "unknown-verifier-signer"));
  const batch = describeProposal(
    proposalFor(accountCall("batch_add_signer", [u32(1), vec([signerScVal(stranger)])])),
    undefined,
    chainRules,
  );
  assert.ok(warn(batch, "unknown-verifier-signer"));
  // A rule already in use that holds such a signer is a warning on the rule.
  const used = { ...payRule, signers: [...payRule.signers, stranger] };
  const paying = describeProposal(
    proposalFor({
      contract: C.nativeAsset,
      function: "transfer",
      args: [address(ACCOUNT), address(PAYEE), i128(1_0000000n)],
    }),
    undefined,
    { rules: [govRule, used] },
  );
  assert.equal(warn(paying, "rule-unknown-verifier")?.severity, "warning");
});

test("the pinned code is compared with the chain's when the decode is given the hashes", () => {
  const batch = (hash: string | undefined) => {
    const pay = scStruct({ to: address(PAYEE), amount: i128(5_000_000n) });
    return describeProposal(
      proposalFor(
        {
          contract: BATCH,
          function: "batch_transfer",
          args: [address(C.nativeAsset), address(ACCOUNT), vec([pay])],
        },
        [
          {
            contract: C.nativeAsset,
            function: "transfer",
            args: [address(ACCOUNT), address(PAYEE), i128(5_000_000n)],
          },
        ],
      ),
      undefined,
      hash === undefined ? {} : { wasmHashes: { [BATCH]: hash } },
    );
  };
  // The pinned build is known without being passed in: the chain's hash is the whole input.
  assert.deepEqual(batch(BATCH_WASM_HASHES[0]).warnings, []);
  assert.equal(warn(batch("cd".repeat(32)), "unverified-batch-contract")?.severity, "critical");
  assert.equal(warn(batch(undefined), "unverified-batch-contract")?.severity, "warning");
  // A shared policy that now runs other code is critical; the pinned code is plain; unread is a warning.
  const addLimit = (hashes: Record<string, string> | undefined) =>
    describeProposal(
      proposalFor(
        accountCall("add_policy", [
          u32(1),
          address(C.spendingLimitPolicy),
          spendingLimitParams(5_0000000n, 100),
        ]),
      ),
      undefined,
      { rules: [payRule, govRule], ...(hashes ? { wasmHashes: hashes } : {}) },
    );
  const pinned = PINNED_TESTNET_CONTRACTS.find((c) => c.address === C.spendingLimitPolicy);
  assert.deepEqual(addLimit({ [C.spendingLimitPolicy]: pinned?.wasmHash ?? "" }).warnings, []);
  const changed = addLimit({ [C.spendingLimitPolicy]: "ee".repeat(32) });
  assert.equal(warn(changed, "pinned-contract-changed")?.severity, "critical");
  assert.equal(warn(addLimit({}), "pinned-contract-unchecked")?.severity, "warning");
  assert.equal(warn(addLimit(undefined), "pinned-contract-unchecked"), undefined);
});

test("a batch whose tree holds calls the list does not mention names and shows them", () => {
  const pay = scStruct({ to: address(PAYEE), amount: i128(5_000_000n) });
  const d = describeProposal(
    proposalFor(
      {
        contract: BATCH,
        function: "batch_transfer",
        args: [address(C.nativeAsset), address(ACCOUNT), vec([pay])],
      },
      [
        {
          contract: C.nativeAsset,
          function: "transfer",
          args: [address(ACCOUNT), address(PAYEE), i128(5_000_000n)],
        },
        {
          contract: C.nativeAsset,
          function: "approve",
          args: [address(ACCOUNT), address(PAYEE_TWO), i128(900_0000000n), u32(5_000_000)],
        },
      ],
    ),
  );
  const mismatch = warn(d, "batch-mismatch");
  assert.equal(mismatch?.severity, "critical");
  assert.ok((mismatch?.message ?? "").includes(`approve on ${C.nativeAsset}`));
  assert.ok((mismatch?.message ?? "").includes(PAYEE_TWO));
  // The extra call is on the screen as a power call, not hidden under the batch line.
  assert.ok(d.lines.some((l) => l.kind === "power" && /POWER CALL: approve/.test(l.text)));
  assert.equal(d.hasPower, true);
});

test("a Default-scope rule with a policy is critical, not just a warning", () => {
  const d = describeProposal(
    proposalFor(
      accountCall("add_context_rule", [
        scopeScVal({ kind: "default" }),
        xdrString("catch all"),
        voidVal(),
        vec(sixKeys.map(signerScVal)),
        policiesMap([{ policy: C.thresholdPolicy, params: thresholdParams(2) }]),
      ]),
    ),
  );
  assert.equal(warn(d, "default-rule-scope")?.severity, "critical");
  assert.equal(warn(d, "default-rule-without-policy"), undefined);
});

test("the decode text never abbreviates a payee, token, spender or contract", () => {
  const muxed = StrKey.encodeMed25519PublicKey(new Uint8Array([...raw(9), 0, 0, 0, 0, 0, 0, 0, 7]));
  const cases: SmartCall[] = [
    {
      contract: C.nativeAsset,
      function: "transfer",
      args: [address(ACCOUNT), address(PAYEE), i128(1n)],
    },
    {
      contract: C.nativeAsset,
      function: "transfer",
      args: [address(ACCOUNT), new Address(muxed).toScVal(), i128(1n)],
    },
    { contract: OTHER, function: "transfer", args: [address(ACCOUNT), address(PAYEE), i128(1n)] },
    {
      contract: C.nativeAsset,
      function: "transfer_from",
      args: [address(PAYEE_TWO), address(ACCOUNT), address(PAYEE), i128(1n)],
    },
    { contract: OTHER, function: "do_thing", args: [u32(1)] },
    accountCall("execute", [address(OTHER), sym("go"), vec([])]),
    accountCall("add_policy", [
      u32(1),
      address(C.spendingLimitPolicy),
      spendingLimitParams(5n, 100),
    ]),
  ];
  for (const c of cases) {
    const text = describeProposal(proposalFor(c), undefined, chainRules)
      .lines.map((l) => l.text)
      .join("\n");
    assert.doesNotMatch(text, /\.\.\./, `${c.function} text is abbreviated: ${text}`);
  }
  const named = describeProposal(proposalFor(cases[1] as SmartCall)).lines[0]?.text ?? "";
  assert.ok(named.includes(PAYEE), "a muxed payee names its whole receiving address");
  assert.match(named, /muxed id 7/);
  // The structured values keep their short form for a renderer that wants one.
  assert.ok(describeProposal(proposalFor(cases[0] as SmartCall)).lines[0]?.values?.[1]?.short);
});

test("each policy setter is read through its own argument names, the weight setter included", () => {
  const weight = (rule: xdr.ScVal, account: string) =>
    describeProposal(
      proposalFor({
        contract: C.weightedThresholdPolicy,
        function: "set_signer_weight",
        args: [signerScVal(sixKeys[0] as SignerRef), u32(2), rule, address(account)],
      }),
      undefined,
      chainRules,
    );
  const ok = weight(ruleArg({ id: 1, name: "payout XLM" }), ACCOUNT);
  assert.match(
    ok.lines[0]?.text ?? "",
    new RegExp(`Change the weight of Ed25519 key ${"0b".repeat(32)} in rule 1 "payout XLM" to 2`),
  );
  assert.equal(warn(ok, "rule-argument-unknown"), undefined);
  assert.equal(warn(ok, "policy-call-other-account"), undefined);
  // The rule and the account the call really carries are the ones that are checked.
  const unknownRule = weight(ruleArg({ id: 9, name: "made up" }), ACCOUNT);
  assert.match(unknownRule.lines[0]?.text ?? "", /rule 9 \(the account has no such rule\)/);
  assert.ok(warn(unknownRule, "rule-argument-unknown"));
  const elsewhere = weight(ruleArg({ id: 1, name: "payout XLM" }), OTHER);
  assert.ok(warn(elsewhere, "policy-call-other-account"));
  assert.ok((warn(elsewhere, "policy-call-other-account")?.message ?? "").includes(OTHER));
  const differs = weight(ruleArg({ id: 1, name: "treasurer", signers: sixSigners }), ACCOUNT);
  assert.ok(warn(differs, "policy-rule-differs"));
  // The weighted policy's threshold setter and the spending limit setter keep their shape.
  const threshold = describeProposal(
    proposalFor({
      contract: C.weightedThresholdPolicy,
      function: "set_threshold",
      args: [u32(2), ruleArg({ id: 1, name: "payout XLM" }), address(OTHER)],
    }),
    undefined,
    chainRules,
  );
  assert.match(threshold.lines[0]?.text ?? "", /rule 1 "payout XLM" to 2/);
  assert.ok(warn(threshold, "policy-call-other-account"));
  const limit = describeProposal(
    proposalFor({
      contract: C.spendingLimitPolicy,
      function: "set_spending_limit",
      args: [i128(5_0000000n), ruleArg({ id: 1, name: "payout XLM" }), address(OTHER)],
    }),
    undefined,
    chainRules,
  );
  assert.match(limit.lines[0]?.text ?? "", /spending limit of rule 1 "payout XLM" to 5 XLM/);
  assert.ok(warn(limit, "policy-call-other-account"));
});

test("a plain transfer gets the destination guards a batch payout gets", () => {
  const transferTo = (to: string, token: string = C.nativeAsset): SmartProposal =>
    proposalFor({
      contract: token,
      function: "transfer",
      args: [address(ACCOUNT), address(to), i128(1000_0000000n)],
    });
  // The token's own address, the treasury itself and a batch contract the chain says runs the pinned build.
  const toToken = describeProposal(transferTo(C.nativeAsset));
  const dest = warn(toToken, "payment-destination");
  assert.equal(dest?.severity, "critical");
  assert.match(dest?.message ?? "", /token contract itself/);
  assert.equal(
    warn(describeProposal(transferTo(ACCOUNT)), "payment-destination")?.severity,
    "critical",
  );
  const known = { wasmHashes: { [BATCH]: BATCH_WASM_HASHES[0] as string } };
  const toBatch = warn(
    describeProposal(transferTo(BATCH), undefined, known),
    "payment-destination",
  );
  assert.equal(toBatch?.severity, "critical");
  assert.match(toBatch?.message ?? "", /batch payout contract/);
  // An ordinary contract payee is a warning to read, an ordinary account has none.
  const contractPayee = StrKey.encodeContract(raw(8));
  assert.equal(
    warn(describeProposal(transferTo(contractPayee)), "payment-to-contract")?.severity,
    "warning",
  );
  assert.deepEqual(describeProposal(transferTo(PAYEE)).warnings, []);
  // The same guard runs for a token the product does not know by name.
  assert.ok(warn(describeProposal(transferTo(OTHER, OTHER)), "payment-destination"));
});

test("a payout approved under a rule without a spending limit is flagged when another rule limits the token", () => {
  const unlimitedSetup: RuleView = {
    id: 0,
    name: "setup",
    scope: { kind: "default" },
    validUntil: null,
    signers: [sixKeys[0] as SignerRef],
    signerIds: [4],
    policies: [],
  };
  const pay = (ruleId: number, rules: RuleView[]) =>
    describeProposal(
      proposalFor(
        {
          contract: C.nativeAsset,
          function: "transfer",
          args: [address(ACCOUNT), address(PAYEE), i128(50_000_0000000n)],
        },
        [],
        [ruleId],
      ),
      undefined,
      { rules, ledger: 4_990_000 },
    );
  // The setup rule skips the limit of rule 1: critical, and the line says which limit is skipped.
  const bypass = warn(pay(0, [unlimitedSetup, govRule, payRule]), "payout-under-unlimited-rule");
  assert.equal(bypass?.severity, "critical");
  assert.match(
    bypass?.message ?? "",
    /"setup" \(rule 0\).*no spending limit.*"payout XLM" \(rule 1\).*100 XLM/,
  );
  // A sibling rule for the same token that needs more approvals is a deliberate escape: a warning.
  const strict: RuleView = {
    ...payRule,
    id: 5,
    name: "large payouts",
    policies: [{ address: C.thresholdPolicy, kind: "threshold", threshold: 3, policyId: 9 }],
  };
  assert.equal(
    warn(pay(5, [govRule, payRule, strict]), "payout-under-unlimited-rule")?.severity,
    "warning",
  );
  // The limited rule itself, a treasury with no limited rule, and an unknown rule list say nothing.
  assert.equal(
    warn(pay(1, [unlimitedSetup, govRule, payRule]), "payout-under-unlimited-rule"),
    undefined,
  );
  assert.equal(warn(pay(0, [unlimitedSetup, govRule]), "payout-under-unlimited-rule"), undefined);
  assert.equal(
    warn(
      describeProposal(
        proposalFor(
          {
            contract: C.nativeAsset,
            function: "transfer",
            args: [address(ACCOUNT), address(PAYEE), i128(1n)],
          },
          [],
          [0],
        ),
      ),
      "payout-under-unlimited-rule",
    ),
    undefined,
  );
});

test("amounts of a token are written in the token's own units, the same number the proposer saw", () => {
  const send = (token: string, amount: bigint) =>
    proposalFor({
      contract: token,
      function: "transfer",
      args: [address(ACCOUNT), address(PAYEE), i128(amount)],
    });
  // A token that reports six decimals: 500000 base units are 0.5, not 500000 and not 0.05.
  const own = describeProposal(send(OTHER, 500_000n), { [OTHER]: { decimals: 6 } });
  assert.match(
    own.lines[0]?.text ?? "",
    /: 0\.5 \(its base units read with the 6 decimals the token reports\) to /,
  );
  assert.ok((own.lines[0]?.text ?? "").includes(OTHER));
  assert.match(
    warn(own, "unknown-token-transfer")?.message ?? "",
    /the 6 decimals the token itself reports/,
  );
  // A Stellar Asset Contract is named in full, with its issuer.
  const usdc = `USDC:${PAYEE}`;
  const sac = describeProposal(send(OTHER, 50_000_000n), {
    [OTHER]: { symbol: usdc, decimals: 7 },
  });
  assert.match(sac.lines[0]?.text ?? "", new RegExp(`Send 5 ${usdc} to `));
  assert.equal(warn(sac, "unknown-token-transfer"), undefined);
  // A token whose decimals could not be read stays in base units and says so.
  const unread = describeProposal(send(OTHER, 500_000n));
  assert.match(unread.lines[0]?.text ?? "", /500000 base units/);
  // A batch of the same token writes every payment in those units too.
  const pay = scStruct({ to: address(PAYEE), amount: i128(500_000n) });
  const batch = describeProposal(
    proposalFor(
      {
        contract: BATCH,
        function: "batch_transfer",
        args: [address(OTHER), address(ACCOUNT), vec([pay])],
      },
      [
        {
          contract: OTHER,
          function: "transfer",
          args: [address(ACCOUNT), address(PAYEE), i128(500_000n)],
        },
      ],
    ),
    { [OTHER]: { decimals: 6 } },
  );
  assert.match(batch.lines.map((l) => l.text).join("\n"), /1\. 0\.5 token C/);
});

test("a signer added by an earlier chunk keeps the signer numbers lined up, so a later chunk can remove it", () => {
  const added = ed25519Signer(C.ed25519Verifier, raw(40));
  const ahead = projectRules(
    [govRule, payRule],
    [{ kind: "add-signer", ruleId: 1, signer: added }],
  );
  const rule = ahead.find((r) => r.id === 1) as RuleView;
  assert.equal(rule.signers.length, rule.signerIds?.length);
  // The account numbers it after the highest number it has given out (6 here).
  assert.equal(rule.signerIds?.[3], 7);
  const removal = describeProposal(
    proposalFor(accountCall("remove_signer", [u32(1), u32(7)])),
    undefined,
    { rules: ahead },
  );
  assert.equal(warn(removal, "signer-not-found"), undefined);
  assert.match(
    removal.lines[0]?.text ?? "",
    new RegExp(`signer number 7 \\(Ed25519 key ${"28".repeat(32)}\\)`),
  );
  // A signer another rule already holds keeps the number the registry gave it.
  const twice = projectRules(
    [govRule, payRule],
    [
      { kind: "add-signer", ruleId: 0, signer: added },
      { kind: "add-signer", ruleId: 1, signer: added },
    ],
  );
  assert.deepEqual(
    twice.map((r) => r.signerIds?.[3]),
    [7, 7],
  );
});

test("a change that weakens a rule is a warning on the screen of a proposal made elsewhere", () => {
  const lower = describeProposal(
    proposalFor({
      contract: C.thresholdPolicy,
      function: "set_threshold",
      args: [u32(1), ruleArg({ id: 1, name: "payout XLM" }), address(ACCOUNT)],
    }),
    undefined,
    chainRules,
  );
  assert.equal(warn(lower, "single-approval")?.severity, "warning");
  assert.match(warn(lower, "single-approval")?.message ?? "", /only 1 approval of its 3 signers/);
  const raise = describeProposal(
    proposalFor({
      contract: C.spendingLimitPolicy,
      function: "set_spending_limit",
      args: [i128(500_0000000n), ruleArg({ id: 1, name: "payout XLM" }), address(ACCOUNT)],
    }),
    undefined,
    chainRules,
  );
  assert.match(
    warn(raise, "spending-limit-raised")?.message ?? "",
    /500 XLM per period where it allows 100 XLM now/,
  );
  // A lower limit is not weakening.
  const cut = describeProposal(
    proposalFor({
      contract: C.spendingLimitPolicy,
      function: "set_spending_limit",
      args: [i128(50_0000000n), ruleArg({ id: 1, name: "payout XLM" }), address(ACCOUNT)],
    }),
    undefined,
    chainRules,
  );
  assert.equal(warn(cut, "spending-limit-raised"), undefined);
  const ends: RuleView = { ...govRule, validUntil: 5_000_000 };
  const open = describeProposal(
    proposalFor(accountCall("update_context_rule_valid_until", [u32(0), voidVal()])),
    undefined,
    { rules: [ends, payRule], ledger: 4_990_000 },
  );
  assert.match(warn(open, "rule-end-cleared")?.message ?? "", /ends at ledger 5000000 now/);
});

test("text from a proposal carries no direction override, so a renderer cannot forget to filter it", () => {
  const d = describeProposal(
    proposalFor({
      contract: OTHER,
      function: "do_thing",
      args: [xdrString("pay \u202eevil\u202c")],
    }),
  );
  const text = d.lines.map((l) => l.text).join("\n");
  assert.ok(!text.includes("\u202e"), "no raw override reaches the decode text");
  assert.match(text, /pay \\u202eevil\\u202c/);
});

test("two rules added by one proposal get two different numbers, and an unreadable period is never shown as NaN", () => {
  const newRule = (name: string, params: xdr.ScVal) =>
    accountCall("add_context_rule", [
      scopeScVal({ kind: "call", contract: C.nativeAsset }),
      xdrString(name),
      voidVal(),
      vec([signerScVal(externalSigner(C.ed25519Verifier, raw(0x61)))]),
      policiesMap([{ policy: C.spendingLimitPolicy, params }]),
    ]);
  const d = describeProposal(
    proposalFor(
      newRule("first", spendingLimitParams(10_0000000n, 100)),
      [
        newRule(
          "second",
          scStruct({ spending_limit: i128(5_0000000n), period_ledgers: xdrString("soon") }),
        ),
      ],
      [0, 0],
    ),
  );
  const added = d.effects.flatMap((e) => (e.kind === "add-rule" ? [e.rule.id] : []));
  assert.equal(added.length, 2);
  assert.notEqual(added[0], added[1]);
  const text = d.lines.map((l) => l.text).join("\n");
  assert.ok(!text.includes("NaN"));
  assert.match(text, /per an unreadable period/);
});

test("a new rule scoped on a policy contract with fewer approvals than governance is critical, and a Default rule with no signer is unsigned", () => {
  const add = (
    scope: Parameters<typeof scopeScVal>[0],
    signers: SignerRef[],
    policies: xdr.ScVal,
    rules: RuleView[] = [govRule, payRule],
  ) =>
    describeProposal(
      proposalFor(
        accountCall("add_context_rule", [
          scopeScVal(scope),
          xdrString("tuner"),
          voidVal(),
          vec(signers.map(signerScVal)),
          policies,
        ]),
      ),
      undefined,
      { rules, ledger: 4_990_000 },
    );
  const team = [
    ed25519Signer(C.ed25519Verifier, raw(0x31)),
    ed25519Signer(C.ed25519Verifier, raw(0x32)),
  ];
  const onPolicy = add(
    { kind: "call", contract: C.thresholdPolicy },
    team,
    policiesMap([{ policy: C.thresholdPolicy, params: thresholdParams(1) }]),
  );
  const found = onPolicy.warnings.find((w) => w.code === "rule-reaches-policy");
  assert.equal(found?.severity, "critical");
  assert.match(found?.message ?? "", /fewer approvals than governance/);
  const onToken = add(
    { kind: "call", contract: C.nativeAsset },
    team,
    policiesMap([{ policy: C.thresholdPolicy, params: thresholdParams(1) }]),
  );
  assert.equal(
    onToken.warnings.find((w) => w.code === "rule-reaches-policy"),
    undefined,
  );
  const unknown = StrKey.encodeContract(Buffer.alloc(32, 77));
  const unsigned = add({ kind: "default" }, [], policiesMap([{ policy: unknown, params: u32(1) }]));
  assert.equal(unsigned.warnings.find((w) => w.code === "unsigned-default")?.severity, "critical");
});

test("a rule added by another client that lets one signer pay past the limit is critical on the approver's screen", () => {
  const add = (policies: xdr.ScVal, signers: SignerRef[], name = "quick pay") =>
    describeProposal(
      proposalFor(
        accountCall("add_context_rule", [
          scopeScVal({ kind: "call", contract: C.nativeAsset }),
          xdrString(name),
          voidVal(),
          vec(signers.map(signerScVal)),
          policies,
        ]),
      ),
      undefined,
      { rules: [govRule, payRule], ledger: 4_990_000 },
    );
  // One signer, no policy, on the limited token: whoever holds that key can pay without the limit.
  const bypass = add(policiesMap([]), [ed25519Signer(C.ed25519Verifier, raw(0x41))]);
  const codes = bypass.warnings.filter((w) => w.severity === "critical").map((w) => w.code);
  assert.ok(codes.includes("limit-bypass-sibling"), JSON.stringify(bypass.warnings));
  assert.match(
    bypass.warnings.find((w) => w.code === "limit-bypass-sibling")?.message ?? "",
    /limit/i,
  );
  // The same rule with the limit and a threshold of its own says nothing of the kind, and a rule the
  // treasury already has (and is not changed) is not repeated.
  const sound = add(
    policiesMap([
      { policy: C.thresholdPolicy, params: thresholdParams(2) },
      { policy: C.spendingLimitPolicy, params: spendingLimitParams(50_0000000n, 17_280) },
    ]),
    [ed25519Signer(C.ed25519Verifier, raw(0x41)), ed25519Signer(C.ed25519Verifier, raw(0x42))],
  );
  assert.equal(
    sound.warnings.find((w) => w.code === "limit-bypass-sibling"),
    undefined,
  );
  assert.equal(
    sound.warnings.find((w) => w.code === "payout-without-limit"),
    undefined,
  );
});

test("an amount of a token whose scale is not known is shown in base units with the contract, never as a number of whole units", () => {
  const token = C.nativeAsset;
  assert.equal(amountText(token, 12_345_678n, {}), `12345678 base units of token ${token}`);
  assert.equal(
    amountText(token, 12_345_678n, { [token]: { symbol: "XLM", decimals: 7 } }),
    "1.2345678 XLM",
  );
  assert.equal(amountText(token, undefined, {}), "an unreadable amount");
});
