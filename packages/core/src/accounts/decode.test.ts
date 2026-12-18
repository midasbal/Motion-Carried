import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import { proposalFromFixture } from "../fixtures.js";
import { TESTNET } from "../network.js";
import { address, i128, scStruct, sym, u32, vec, voidVal, xdrString } from "../scval.js";
import { TESTNET_CONTRACTS as C } from "../testnet-contracts.js";
import { describeProposal, shortWalletValue } from "./decode.js";
import { policiesMap, spendingLimitParams, thresholdParams } from "./deploy.js";
import { assembleProposal, type SmartCall, type SmartProposal } from "./proposal.js";
import { type RuleView, scopeScVal } from "./rules.js";
import { ed25519Signer, externalSigner, signerScVal } from "./signers.js";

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
function proposalFor(call: SmartCall, subs: SmartCall[] = []): SmartProposal {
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
    ruleIds: Array<number>(1 + subs.length).fill(1),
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

test("ordinary governance calls are named plainly and carry no warning", () => {
  const add = describeProposal(proposalFor(accountCall("remove_context_rule", [u32(4)])));
  assert.deepEqual(add.warnings, []);
  assert.equal(add.hasPower, false);
  assert.equal(add.lines[0]?.kind, "governance");
  assert.match(add.lines[0]?.text ?? "", /Remove rule 4/);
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
      batchWasmHashOf: { [BATCH]: HASH },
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
const govRule: RuleView = {
  id: 0,
  name: "governance",
  scope: { kind: "call", contract: ACCOUNT },
  validUntil: null,
  signers: sixKeys,
  signerIds: [4, 5, 6],
  policies: [{ address: C.thresholdPolicy, kind: "threshold", threshold: 3 }],
};
const payRule: RuleView = {
  id: 1,
  name: "payout XLM",
  scope: { kind: "call", contract: C.nativeAsset },
  validUntil: null,
  signers: sixKeys,
  signerIds: [4, 5, 6],
  policies: [
    { address: C.thresholdPolicy, kind: "threshold", threshold: 2 },
    {
      address: C.spendingLimitPolicy,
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
      args: [
        u32(3),
        scStruct({ id: u32(1), name: xdr.ScVal.scvString("payout XLM") }),
        address(ACCOUNT),
      ],
    }),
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
      args: [
        i128(5n),
        scStruct({ id: u32(1), name: xdr.ScVal.scvString("payout XLM") }),
        address(ACCOUNT),
      ],
    }),
  );
  assert.match(limit.lines[0]?.text ?? "", /Change the spending limit of rule 1/);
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
  assert.match(d.lines[0]?.text ?? "", /GAEQSC\.\.\.SH7S/);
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
  assert.match(text, /named "spender"\. Scope: only calls to contract C/);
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
    batchWasmHashOf: { [BATCH]: HASH },
  });
  assert.deepEqual(verified.warnings, []);
  const other = describeProposal(proposalFor(root, [child(C.nativeAsset)]), undefined, {
    knownBatchWasmHashes: [HASH],
    batchWasmHashOf: { [BATCH]: "cd".repeat(32) },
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
