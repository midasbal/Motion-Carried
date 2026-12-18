import assert from "node:assert/strict";
import test from "node:test";
import { xdr } from "@stellar/stellar-sdk";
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
    { rpc: rpcReturning({ status: "NOT_FOUND", oldestLedgerCloseTime: 1_796_000_000 }) },
    TESTNET,
    chunkOf(),
    "ab".repeat(32),
  );
  assert.deepEqual(missing, { state: "pending", oldestLedgerCloseTime: 1_796_000_000 });
});
