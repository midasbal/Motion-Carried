import assert from "node:assert/strict";
import { test } from "node:test";
import type { rpc } from "@stellar/stellar-sdk";
import { proposalFromFixture } from "../fixtures.js";
import { TESTNET } from "../network.js";
import { beginChunk, openProposal } from "./lifecycle.js";
import { newProposal, type Proposal } from "./model.js";
import { reconcileSmartChunk } from "./run.js";

const NOW = 1_800_000_000;

function sent(): Proposal {
  const { proposal } = proposalFromFixture("varial-test-b.json");
  const made = openProposal(
    newProposal({
      kind: "smart",
      network: "testnet",
      creator: "GAAAA",
      createdAt: NOW,
      chunks: [proposal],
    }),
    NOW,
  );
  return beginChunk({ ...made, status: "ready" }, 0, {
    txHash: "ab".repeat(32),
    at: NOW,
    validUntil: NOW + 130,
  });
}

const serverSaying = (answer: object): rpc.Server =>
  ({ getTransaction: async () => answer }) as unknown as rpc.Server;

test("reconcile: a hash the network no longer remembers is unknown, not released; one that cannot land any more is released", async () => {
  const p = sent();
  // The RPC only remembers the last week; this was sent before that window began.
  const outside = await reconcileSmartChunk(
    serverSaying({ status: "NOT_FOUND", oldestLedgerCloseTime: NOW + 86_400 }),
    TESTNET,
    p,
    0,
    NOW + 86_400 * 2,
  );
  assert.equal(outside.outcome, "unknown");
  assert.equal(outside.proposal.chunks[0]?.state, "submitted", "nothing is released on a guess");
  assert.match(outside.detail ?? "", /no longer remembers/);

  const waiting = await reconcileSmartChunk(
    serverSaying({ status: "NOT_FOUND", oldestLedgerCloseTime: NOW - 100 }),
    TESTNET,
    p,
    0,
    NOW + 10,
  );
  assert.equal(waiting.outcome, "waiting");

  const released = await reconcileSmartChunk(
    serverSaying({ status: "NOT_FOUND", oldestLedgerCloseTime: NOW - 100 }),
    TESTNET,
    p,
    0,
    NOW + 500,
  );
  assert.equal(released.outcome, "released");
  assert.equal(released.proposal.chunks[0]?.state, "pending");
  assert.equal(released.proposal.status, "ready");
});

test("reconcile: a transaction that is not this chunk's settles nothing", async () => {
  const p = sent();
  const other = await reconcileSmartChunk(
    serverSaying({ status: "SUCCESS", envelopeXdr: undefined, ledger: 9 }),
    TESTNET,
    p,
    0,
    NOW + 5,
  );
  assert.notEqual(other.outcome, "executed");
  assert.notEqual(other.proposal.chunks[0]?.state, "executed");
});
