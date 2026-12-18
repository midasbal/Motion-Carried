import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import { TESTNET } from "../network.js";
import { address, i128, scStruct, sym, u32, vec } from "../scval.js";
import { TESTNET_CONTRACTS as C } from "../testnet-contracts.js";
import { describeProposal } from "./decode.js";
import { assembleProposal, type SmartCall, type SmartProposal } from "./proposal.js";

const raw = (n: number): Uint8Array => new Uint8Array(32).fill(n);
const ACCOUNT = StrKey.encodeContract(raw(1));
const OTHER = StrKey.encodeContract(raw(2));
const BATCH = StrKey.encodeContract(raw(3));
const PAYEE = StrKey.encodeEd25519PublicKey(raw(9));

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

test("a batch payout is summarised once with its total", () => {
  const pay = (n: bigint) => scStruct({ to: address(PAYEE), amount: i128(n) });
  const root: SmartCall = {
    contract: BATCH,
    function: "batch_transfer",
    args: [address(C.nativeAsset), address(ACCOUNT), vec([pay(10_000_000n), pay(20_000_000n)])],
  };
  const transfer = (n: bigint): SmartCall => ({
    contract: C.nativeAsset,
    function: "transfer",
    args: [address(ACCOUNT), address(PAYEE), i128(n)],
  });
  const d = describeProposal(proposalFor(root, [transfer(10_000_000n), transfer(20_000_000n)]));
  assert.match(d.lines[0]?.text ?? "", /Batch payout .* 2 payments of XLM, 3 XLM in total/);
  assert.equal(d.lines.length, 3);
});

test("an unknown call is flagged for careful reading", () => {
  const d = describeProposal(
    proposalFor({ contract: OTHER, function: "do_thing", args: [u32(1)] }),
  );
  assert.equal(d.warnings[0]?.code, "unrecognized-call");
});
