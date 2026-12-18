import assert from "node:assert/strict";
import { test } from "node:test";
import { type ChainRecording, replayHorizon, replayRpc } from "@motion-carried/core";
import { loadFixture } from "@motion-carried/core/fixtures";
import { MemoryBooks } from "./memory.js";
import { type BooksEnv, bookStatement, syncBook } from "./sync.js";
import type { BookRegistration } from "./types.js";

const rec = loadFixture<ChainRecording & { accounts: Record<string, { label: string }> }>(
  "books-classic.json",
) as ChainRecording & { accounts: Record<string, { label: string }> };
const idOf = (label: string): string => {
  const hit = Object.entries(rec.accounts).find(([, v]) => v.label === label);
  if (!hit) throw new Error(`no ${label}`);
  return hit[0];
};
const network = {
  name: "testnet",
  passphrase: "Test SDF Network ; September 2015",
  horizonUrl: "x",
} as BooksEnv["network"];
const clock = { t: 1000 };
const envOf = (over: Partial<BooksEnv> = {}): BooksEnv => ({
  network,
  horizon: replayHorizon(rec),
  now: () => clock.t,
  ...over,
});
const reg = (
  treasury: string,
  kind: "smart" | "classic",
  fromLedger = 0,
  atCreation = false,
): BookRegistration => ({
  network: "testnet",
  treasury,
  kind,
  fromLedger,
  atCreation,
  registeredAt: 1,
});

test("a classic treasury syncs from its creation, again changes nothing, and its statement is proved", async () => {
  const store = new MemoryBooks();
  const id = idOf("B");
  const { state } = await store.registerBook(reg(id, "classic"));
  const first = await syncBook(envOf(), store, state);
  assert.ok(first.movements > 0);
  assert.equal(first.startsAtCreation, true);
  assert.equal(first.lastError, undefined);
  const second = await syncBook(envOf(), store, first);
  assert.equal(second.movements, first.movements, "a second pass stores nothing twice");
  const out = await bookStatement(envOf(), store, "testnet", id);
  assert.ok(out);
  assert.equal(
    out.statement.proven,
    true,
    JSON.stringify(out.statement.assets.map((a) => a.proof.text)),
  );
});

test("a failed read keeps the position and shows the error; the next pass carries on", async () => {
  const store = new MemoryBooks();
  const id = idOf("A");
  const { state } = await store.registerBook(reg(id, "classic"));
  const broken = replayHorizon(rec);
  let calls = 0;
  const flaky = {
    url: broken.url,
    get: <T>(p: string): Promise<T> => {
      calls += 1;
      if (calls > 2) return Promise.reject(new Error("Horizon answered 503"));
      return broken.get<T>(p);
    },
  };
  const bad = await syncBook(envOf({ horizon: flaky }), store, state);
  assert.match(bad.lastError ?? "", /503/);
  assert.equal(bad.throughLedger, 0);
  const good = await syncBook(envOf(), store, bad);
  assert.equal(good.lastError, undefined);
  assert.ok(good.throughLedger > 0);
});

test("a smart treasury that starts before the RPC's window gets an exact gap and an unproven statement", async () => {
  const store = new MemoryBooks();
  const id = idOf("A");
  const acct = rec.accounts[id];
  assert.ok(acct);
  const rpc = replayRpc(acct.events, { latestLedger: 6320065, oldestLedger: 6319920 });
  const { state } = await store.registerBook(reg(id, "smart", 6319900, true));
  const synced = await syncBook(envOf({ rpc }), store, state);
  assert.deepEqual(
    synced.gaps.map((g) => [g.from, g.to]),
    [[6319900, 6319919]],
  );
  // The same pass again does not add the gap twice.
  const again = await syncBook(envOf({ rpc }), store, synced);
  assert.equal(again.gaps.length, 1);
  assert.equal(again.throughLedger, 6320065);
});

test("a second RPC that returns the same movements is recorded as agreeing, and one that does not as differing", async () => {
  const store = new MemoryBooks();
  const id = idOf("A");
  const acct = rec.accounts[id];
  assert.ok(acct);
  const health = { latestLedger: 6320065, oldestLedger: 6319000 };
  const rpc = replayRpc(acct.events, health);
  const { state } = await store.registerBook(reg(id, "smart", 6319900, true));
  const agree = await syncBook(envOf({ rpc, rpc2: replayRpc(acct.events, health) }), store, state);
  const c1 = agree.crossChecks.find((c) => c.id === "second-rpc");
  assert.equal(c1?.ok, true, c1?.text);

  const store2 = new MemoryBooks();
  const { state: s2 } = await store2.registerBook(reg(id, "smart", 6319900, true));
  const missing = replayRpc(acct.events.slice(1), health);
  const differ = await syncBook(envOf({ rpc, rpc2: missing }), store2, s2);
  const c2 = differ.crossChecks.find((c) => c.id === "second-rpc");
  assert.equal(c2?.ok, false);
  assert.match(c2?.text ?? "", /differs/);
});

test("a classic treasury's effects are compared with the RPC's contract events", async () => {
  const store = new MemoryBooks();
  const id = idOf("A");
  const acct = rec.accounts[id];
  assert.ok(acct);
  const rpc = replayRpc(acct.events, { latestLedger: 6320065, oldestLedger: 6319000 });
  const { state } = await store.registerBook(reg(id, "classic"));
  const synced = await syncBook(envOf({ rpc }), store, state);
  const c = synced.crossChecks.find((x) => x.id === "effects-vs-events");
  assert.ok(c, "the cross-check ran");
  assert.equal(c.ok, true, c.text);
});

test("a treasury registered after it was created needs a stated checkpoint and says so", async () => {
  const store = new MemoryBooks();
  const id = idOf("A");
  const acct = rec.accounts[id];
  assert.ok(acct);
  const rpc = replayRpc(acct.events, { latestLedger: 6320065, oldestLedger: 6319000 });
  const { state } = await store.registerBook(reg(id, "smart", 6319900, false));
  await syncBook(envOf({ rpc }), store, state);
  const out = await bookStatement(envOf({ rpc }), store, "testnet", id);
  assert.ok(out);
  assert.equal(out.statement.proven, false);
  assert.equal(
    out.statement.opening.kind,
    "unknown",
    "an opening nobody showed is not called creation",
  );
  assert.ok(out.statement.notes.some((n) => /checkpoint/.test(n)));
});
