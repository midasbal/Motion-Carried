import assert from "node:assert/strict";
import { test } from "node:test";
import type { rpc } from "@stellar/stellar-sdk";
import { proposalFromFixture } from "../fixtures.js";
import { TESTNET } from "../network.js";
import {
  reconcileSent,
  type SentNotes,
  type SentRecord,
  sentRecordOf,
  settleEarlier,
  syncSentNotes,
} from "./inflight.js";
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

test("a transaction that is on the chain but cannot be read is never released", async () => {
  const p = sent();
  const unreadable = await reconcileSmartChunk(
    serverSaying({ status: "SUCCESS", envelopeXdr: undefined, ledger: 9 }),
    TESTNET,
    p,
    0,
    NOW + 500,
  );
  assert.equal(unreadable.outcome, "unknown");
  assert.equal(unreadable.proposal.chunks[0]?.state, "submitted", "the chunk stays marked as sent");
  assert.match(unreadable.detail ?? "", /no transaction body/);
});

test("a noted smart transaction the RPC no longer holds is settled from its nonce", async () => {
  const p = sent();
  const record = sentRecordOf(p, 0);
  assert.ok(record);
  assert.equal(record.guard.kind, "nonce");
  const open = { ...p, chunks: p.chunks.map((c) => ({ ...c, state: "pending" as const })) };
  const gone = (used: boolean): rpc.Server =>
    ({
      getTransaction: async () => ({ status: "NOT_FOUND", oldestLedgerCloseTime: NOW + 86_400 }),
      getLedgerEntries: async () => ({ entries: used ? [{}] : [] }),
    }) as unknown as rpc.Server;
  // The authorization was used: the chunk is consumed, never released and never counted as paid.
  const used = await reconcileSent(
    { ...open, status: "ready" },
    [record],
    { rpc: gone(true) },
    TESTNET,
    NOW + 86_400 * 2,
  );
  assert.equal(used.results[0]?.outcome, "consumed");
  assert.equal(used.results[0]?.done, false, "the note stays: its hash is still worth having");
  assert.equal(used.proposal.chunks[0]?.state, "consumed");
  // Unused and past its deadline: it can no longer land, so the chunk goes back to pending.
  const free = await reconcileSent(
    { ...open, status: "ready" },
    [record],
    { rpc: gone(false) },
    TESTNET,
    NOW + 86_400 * 2,
  );
  assert.equal(free.results[0]?.outcome, "released");
  assert.equal(free.results[0]?.done, true);
  assert.equal(free.proposal.chunks[0]?.state, "pending");
  // A note for another proposal's chunk is set aside, not applied.
  const other = await reconcileSent(
    { ...open, status: "ready", id: "f".repeat(64) },
    [record],
    { rpc: gone(false) },
    TESTNET,
    NOW,
  );
  assert.equal(other.results[0]?.outcome, "stale");
});

/** Notes kept in memory, as a page keeps them in its own storage. */
function memoryNotes(): SentNotes & { held: Map<number, SentRecord> } {
  const held = new Map<number, SentRecord>();
  return {
    held,
    load: () => ({ records: [...held.values()], unreadable: [] }),
    save: (r) => void held.set(r.chunk, r),
    remove: (k) => void held.delete(k.chunk),
  };
}

test("notes follow the proposal: a chunk in the sent state has one, every other chunk has none", () => {
  const notes = memoryNotes();
  const p = sent();
  syncSentNotes(notes, p);
  assert.equal(notes.held.get(0)?.txHash, "ab".repeat(32));
  syncSentNotes(notes, { ...p, chunks: p.chunks.map((c) => ({ ...c, state: "pending" })) });
  assert.equal(notes.held.size, 0);
});

test("earlier notes are settled from the chain first, and the ones that are settled are removed", async () => {
  const notes = memoryNotes();
  const sentOne = sent();
  syncSentNotes(notes, sentOne);
  const p = {
    ...sentOne,
    status: "ready" as const,
    chunks: sentOne.chunks.map((c) => ({ ...c, state: "pending" as const })),
  };
  const idle = await settleEarlier(memoryNotes(), p, {}, TESTNET, NOW);
  assert.deepEqual(idle.results, []);
  const waiting = await settleEarlier(
    notes,
    p,
    { rpc: serverSaying({ status: "NOT_FOUND", oldestLedgerCloseTime: NOW - 100 }) },
    TESTNET,
    NOW + 10,
  );
  assert.equal(waiting.stop, "Chunk 1: waiting.");
  assert.equal(notes.held.size, 1, "a transaction that can still land keeps its note");
  const released = await settleEarlier(
    notes,
    p,
    { rpc: serverSaying({ status: "NOT_FOUND", oldestLedgerCloseTime: NOW - 100 }) },
    TESTNET,
    NOW + 500,
  );
  assert.equal(released.stop, undefined);
  assert.equal(notes.held.size, 0);
});
