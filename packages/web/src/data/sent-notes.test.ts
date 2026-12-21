import assert from "node:assert/strict";
import { test } from "node:test";
import type { SentRecord } from "@motion-carried/core";
import { browserSentNotes, SENT_KEY } from "./sent-notes.js";
import { memoryStore } from "./test-support.js";

const PROPOSAL = "ab".repeat(32);
const record = (chunk: number): SentRecord => ({
  format: "motion-carried-sent",
  version: 1,
  proposal: PROPOSAL,
  network: "testnet",
  treasury: "CT",
  chunk,
  txHash: `${chunk}`.repeat(64).slice(0, 64),
  at: 100,
  validUntil: 400,
  guard: { kind: "sequence", sequence: "7" },
});

test("a note kept before a send is there after a reload, one per chunk", () => {
  const store = memoryStore();
  const notes = browserSentNotes(store);
  notes.save(record(0));
  notes.save(record(1));
  notes.save({ ...record(0), txHash: "c".repeat(64) });
  const again = browserSentNotes(store).load("testnet", PROPOSAL);
  assert.deepEqual(again.unreadable, []);
  assert.deepEqual(
    again.records.map((r) => [r.chunk, r.txHash.slice(0, 2)]),
    [
      [1, "11"],
      [0, "cc"],
    ],
    "sending a chunk again replaces its note",
  );
  assert.deepEqual(notes.load("testnet", "cd".repeat(32)).records, [], "another proposal has none");
});

test("a settled chunk's note goes, and the last one takes the key with it", () => {
  const store = memoryStore();
  const notes = browserSentNotes(store);
  notes.save(record(0));
  notes.remove({ network: "testnet", proposal: PROPOSAL, chunk: 0 });
  assert.equal(store.getItem(`${SENT_KEY}:testnet:${PROPOSAL}`), null);
  notes.remove({ network: "testnet", proposal: PROPOSAL, chunk: 3 });
});

test("a note that cannot be read is named and left alone, and never hides the others", () => {
  const store = memoryStore();
  const key = `${SENT_KEY}:testnet:${PROPOSAL}`;
  store.setItem(key, JSON.stringify(["not a note", JSON.stringify(record(1))]));
  const notes = browserSentNotes(store);
  const loaded = notes.load("testnet", PROPOSAL);
  assert.equal(loaded.records.length, 1);
  assert.match(loaded.unreadable[0] ?? "", /note 1/);
  notes.save(record(2));
  assert.equal(JSON.parse(store.getItem(key) ?? "[]").length, 3, "the unreadable note is kept");
  store.setItem(key, "{");
  assert.match(notes.load("testnet", PROPOSAL).unreadable[0] ?? "", /notes kept in this browser/);
  assert.throws(() => notes.save(record(0)), /could not be read/);
});
