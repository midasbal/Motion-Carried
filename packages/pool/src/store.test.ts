import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openProposal, type Proposal } from "@motion-carried/core";
import postgres from "postgres";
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
    // The sweep pages through every open row, oldest update first, whatever the page size.
    const seen: string[] = [];
    let after: { updatedAt: number; id: string } | undefined;
    for (;;) {
      const page = await store.listOpen(2, after);
      if (page.length === 0) break;
      seen.push(...page.map((s) => s.proposal.id));
      const last = page[page.length - 1];
      if (!last) break;
      after = { updatedAt: last.updatedAt, id: last.proposal.id };
    }
    assert.equal(seen.length, 5);
    assert.equal(new Set(seen).size, 5, "no row twice, none skipped");

    // Retention: only an expired or cancelled proposal that never got an approval is pruned.
    const lonely = entry(world, T0 + 200, "expired");
    const approved = entry(world, T0 + 210, "expired");
    const kept = {
      ...approved,
      proposal: { ...approved.proposal, approvals: [{ chunk: 0, signer: "x" }] as never },
    };
    await store.put(lonely, null);
    await store.put(kept, null);
    assert.equal(await store.pruneUnapproved(T0 + 100), 0, "not older than the cutoff");
    assert.equal(await store.pruneUnapproved(Number.MAX_SAFE_INTEGER), 1);
    assert.equal(await store.get(lonely.proposal.id), undefined);
    assert.ok(await store.get(kept.proposal.id), "an approved proposal is kept");
    assert.ok(await store.get(done.proposal.id), "an executed proposal is kept");
    assert.equal((await store.stats()).proposals, 7);

    // Lookup by transaction hash, for sent and for classic chunks.
    const base = entry(world, T0 + 300);
    const chunk0 = base.proposal.chunks[0];
    if (!chunk0) throw new Error("no chunk");
    const withTx = {
      ...base,
      proposal: {
        ...base.proposal,
        chunks: [{ ...chunk0, state: "submitted" as const, txHash: "ab".repeat(32) }],
      },
    };
    await store.put(withTx, null);
    const found = await store.findByTx("testnet", "ab".repeat(32), 5);
    assert.deepEqual(
      found.map((s) => s.proposal.id),
      [withTx.proposal.id],
    );
    assert.equal((await store.findByTx("mainnet", "ab".repeat(32), 5)).length, 0);
    assert.equal((await store.findByTx("testnet", "cd".repeat(32), 5)).length, 0);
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
  const throwaway = postgres(url, { max: 1, onnotice: () => {} });
  await throwaway`drop table if exists proposals`;
  await throwaway.end({ timeout: 5 });
  await storeContract(async () => new PostgresStore(url));
});
