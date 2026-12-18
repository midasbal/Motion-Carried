import assert from "node:assert/strict";
import test from "node:test";
import {
  Account,
  Address,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { loadFixture, proposalFromFixture } from "../fixtures.js";
import { TESTNET } from "../network.js";
import type { ChunkRecord } from "../proposals/model.js";
import { confirmChunk } from "./confirm.js";

/** The recorded Test B payment: a real transaction on testnet that paid the proposal in the fixture. */
const tx = loadFixture<{
  hash: string;
  ledger: number;
  envelopeXdr: string;
  resultMetaXdr: string;
  otherMetaXdr: string;
}>("varial-test-b-tx.json");
const { proposal } = proposalFromFixture("varial-test-b.json");
// Built directly: the altered chunk below would be refused by newProposal, which is the point of the
// check under test (a pool or client must not rely on that alone).
const chunkOf = (signable = proposal): ChunkRecord => ({ index: 0, signable, state: "pending" });

const rpcReturning = (over: Record<string, unknown> = {}) =>
  ({
    async getTransaction() {
      return {
        status: "SUCCESS",
        ledger: tx.ledger,
        envelopeXdr: xdr.TransactionEnvelope.fromXDR(tx.envelopeXdr, "base64"),
        resultMetaXdr: xdr.TransactionMeta.fromXDR(tx.resultMetaXdr, "base64"),
        ...over,
      };
    },
  }) as never;

test("a transaction that runs the chunk's call with its authorization and consumes its nonce counts as executed", async () => {
  const out = await confirmChunk({ rpc: rpcReturning() }, TESTNET, chunkOf(), tx.hash);
  assert.deepEqual(out, { state: "executed", ledger: tx.ledger });
});

test("a transaction that carries the entry but calls something else is not this chunk's execution", async () => {
  // The host accepts a transaction that carries an authorization entry it never uses (observed
  // on testnet); the chunk here asks for another amount than the transaction paid.
  const other = { ...proposal, call: { ...proposal.call, args: [...proposal.call.args] } };
  other.call.args[2] = xdr.ScVal.scvI128(
    new xdr.Int128Parts({ hi: xdr.Int64.fromString("0"), lo: xdr.Uint64.fromString("1") }),
  ).toXDR("base64");
  const out = await confirmChunk(
    { rpc: rpcReturning() },
    TESTNET,
    chunkOf(other as never),
    tx.hash,
  );
  assert.equal(out.state, "mismatch");
});

test("a successful transaction that did not consume the chunk's nonce is not an execution", async () => {
  const out = await confirmChunk(
    {
      rpc: rpcReturning({ resultMetaXdr: xdr.TransactionMeta.fromXDR(tx.otherMetaXdr, "base64") }),
    },
    TESTNET,
    chunkOf(),
    tx.hash,
  );
  assert.equal(out.state, "mismatch");
  assert.match((out as { reason: string }).reason, /without using this chunk's authorization/);
});

test("a failed attempt is reported as failed and an unknown hash as not seen yet", async () => {
  const failed = await confirmChunk(
    { rpc: rpcReturning({ status: "FAILED" }) },
    TESTNET,
    chunkOf(),
    tx.hash,
  );
  assert.equal(failed.state, "failed");
  const missing = await confirmChunk(
    {
      rpc: rpcReturning({
        status: "NOT_FOUND",
        oldestLedger: 5_000,
        oldestLedgerCloseTime: 1_796_000_000,
      }),
    },
    TESTNET,
    chunkOf(),
    "ab".repeat(32),
  );
  assert.deepEqual(missing, {
    state: "pending",
    oldestLedger: 5_000,
    oldestLedgerCloseTime: 1_796_000_000,
  });
});

/** The same authorization entry, carried by a transaction that calls another contract which makes the call. */
function wrappedEnvelope(): xdr.TransactionEnvelope {
  const original = TransactionBuilder.fromXDR(
    xdr.TransactionEnvelope.fromXDR(tx.envelopeXdr, "base64").toXDR("base64"),
    TESTNET.passphrase,
  );
  const inner = "innerTransaction" in original ? original.innerTransaction : original;
  const op = inner.operations[0];
  if (op?.type !== "invokeHostFunction") throw new Error("the fixture is not a contract call");
  const proxy = StrKey.encodeContract(Buffer.alloc(32, 7));
  const wrapper = TransactionBuilder.fromXDR(
    new TransactionBuilder(new Account(Keypair.random().publicKey(), "1"), {
      fee: "100",
      networkPassphrase: TESTNET.passphrase,
    })
      .addOperation(
        Operation.invokeHostFunction({
          func: xdr.HostFunction.hostFunctionTypeInvokeContract(
            new xdr.InvokeContractArgs({
              contractAddress: new Address(proxy).toScAddress(),
              functionName: "forward",
              args: [
                new Address(proposal.call.contract).toScVal(),
                xdr.ScVal.scvSymbol(proposal.call.function),
                xdr.ScVal.scvVec(proposal.call.args.map((a) => xdr.ScVal.fromXDR(a, "base64"))),
              ],
            }),
          ),
          auth: op.auth ?? [],
        }),
      )
      .setTimeout(60)
      .build()
      .toXDR(),
    TESTNET.passphrase,
  );
  return wrapper.toEnvelope();
}

test("the chunk's authorization used through a wrapper contract still counts, and is marked as wrapped", async () => {
  // Observed on testnet: the host accepts an approved entry for the call made inside another contract.
  const out = await confirmChunk(
    { rpc: rpcReturning({ envelopeXdr: wrappedEnvelope() }) },
    TESTNET,
    chunkOf(),
    tx.hash,
  );
  assert.deepEqual(out, { state: "executed", ledger: tx.ledger, wrapped: true });
});

test("a wrapper that carries the entry but whose chunk asks for another call is refused", async () => {
  const other = { ...proposal, call: { ...proposal.call, args: [...proposal.call.args] } };
  other.call.args[2] = xdr.ScVal.scvI128(
    new xdr.Int128Parts({ hi: xdr.Int64.fromString("0"), lo: xdr.Uint64.fromString("1") }),
  ).toXDR("base64");
  const out = await confirmChunk(
    { rpc: rpcReturning({ envelopeXdr: wrappedEnvelope() }) },
    TESTNET,
    chunkOf(other as never),
    tx.hash,
  );
  assert.equal(out.state, "mismatch");
});
