import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openProposal, type Proposal } from "@motion-carried/core";
import { makeWorld, T0, type World } from "./fixtures.js";
import { PostgresStore } from "./postgres.js";
import { SqliteStore } from "./sqlite.js";
import { type PoolStore, StoreConflict } from "./store.js";

function entry(world: World, at: number, status?: Proposal["status"]) {
  const base = openProposal(world.smartDraft(at).proposal, at);
  const key = world.keys[0];
  if (!key) throw new Error("no key");
  return {
    proposal: status ? { ...base, status } : base,
    proof: world.proof(base, key),
    updatedAt: at,
  };
}

/** The same behaviour is required of every adapter. */
export async function storeContract(make: () => Promise<PoolStore>): Promise<void> {
  const world = makeWorld();
  const store = await make();
  try {
    const one = entry(world, T0);
    assert.equal(await store.get(one.proposal.id), undefined);
    assert.equal(await store.put(one, null), 1);
    const got = await store.get(one.proposal.id);
    assert.equal(got?.version, 1);
    assert.equal(got?.proposal.id, one.proposal.id);
    assert.deepEqual(got?.proof, one.proof);
    await assert.rejects(
      () => store.put(one, null),
      StoreConflict,
      "a stored id cannot be inserted twice",
    );
    assert.equal(await store.put({ ...one, updatedAt: T0 + 1 }, 1), 2);
    await assert.rejects(
      () => store.put({ ...one, updatedAt: T0 + 2 }, 1),
      StoreConflict,
      "a stale version loses",
    );
    await assert.rejects(
      () => store.put(entry(world, T0 + 50), 3),
      StoreConflict,
      "a missing id cannot be updated",
    );

    for (let i = 1; i <= 4; i++) await store.put(entry(world, T0 + i * 10), null);
    const treasury = one.proposal.treasury;
    const all = await store.list({ network: "testnet", treasury, limit: 10 });
    assert.deepEqual(
      all.items.map((s) => s.proposal.createdAt),
      [T0 + 40, T0 + 30, T0 + 20, T0 + 10, T0],
    );
    const p1 = await store.list({ network: "testnet", treasury, limit: 2 });
    assert.equal(p1.items.length, 2);
    assert.ok(p1.next);
    const p2 = await store.list({
      network: "testnet",
      treasury,
      limit: 2,
      ...(p1.next ? { cursor: p1.next } : {}),
    });
    assert.deepEqual(
      p2.items.map((s) => s.proposal.createdAt),
      [T0 + 20, T0 + 10],
    );
    const p3 = await store.list({
      network: "testnet",
      treasury,
      limit: 2,
      ...(p2.next ? { cursor: p2.next } : {}),
    });
    assert.deepEqual(
      p3.items.map((s) => s.proposal.createdAt),
      [T0],
    );
    assert.equal(p3.next, undefined);
    assert.equal((await store.list({ network: "mainnet", treasury, limit: 10 })).items.length, 0);
    assert.equal(
      (await store.list({ network: "testnet", treasury, limit: 10, statuses: ["executed"] })).items
        .length,
      0,
    );
    assert.equal(
      (
        await store.list({
          network: "testnet",
          treasury,
          limit: 10,
          statuses: ["collecting", "ready"],
        })
      ).items.length,
      5,
    );

    assert.equal(await store.countOpen("testnet", treasury), 5);
    const done = entry(world, T0 + 100, "executed");
    await store.put(done, null);
    assert.equal(await store.countOpen("testnet", treasury), 5);
    assert.deepEqual(await store.stats(), { proposals: 6, open: 5 });
    const open = await store.listOpen(3);
    assert.equal(open.length, 3);
    assert.ok(open.every((s) => s.proposal.status === "collecting"));
    assert.equal(await store.deleteFinishedBefore(T0 + 100), 0, "not older than the cutoff");
    assert.equal(await store.deleteFinishedBefore(T0 + 101), 1);
    assert.equal((await store.stats()).proposals, 5);
  } finally {
    await store.close();
  }
}

test("sqlite store meets the contract", async () => {
  await storeContract(async () => new SqliteStore(":memory:"));
});

test("sqlite store keeps proposals across a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-store-"));
  try {
    const path = join(dir, "nested", "pool.sqlite");
    const world = makeWorld();
    const e = entry(world, T0);
    const first = new SqliteStore(path);
    await first.put(e, null);
    await first.put({ ...e, updatedAt: T0 + 5 }, 1);
    await first.close();
    const second = new SqliteStore(path);
    const got = await second.get(e.proposal.id);
    assert.equal(got?.version, 2);
    assert.equal(got?.updatedAt, T0 + 5);
    await second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const url = process.env.POOL_TEST_DATABASE_URL;
test("postgres store meets the contract (runs only with POOL_TEST_DATABASE_URL set to a throwaway database)", {
  skip: url ? false : "no database configured",
}, async () => {
  if (!url) return;
  const clean = new PostgresStore(url);
  await clean.get("00".repeat(32));
  await clean.deleteFinishedBefore(Number.MAX_SAFE_INTEGER);
  for (const s of await clean.listOpen(10_000))
    await clean.put(
      { proposal: { ...s.proposal, status: "executed" }, proof: s.proof, updatedAt: 0 },
      s.version,
    );
  await clean.deleteFinishedBefore(Number.MAX_SAFE_INTEGER);
  await clean.close();
  await storeContract(async () => new PostgresStore(url));
});
