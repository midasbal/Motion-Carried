import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { PoolClient, PoolError, type PoolEvent } from "@motion-carried/core";
import type { Keypair } from "@stellar/stellar-sdk";
import { makeContext } from "./context.js";
import { createPool } from "./handlers.js";
import { sentence } from "./messages.js";
import { events } from "./routes/feed.js";
import { SqliteStore } from "./sqlite.js";
import { makeWorld, T0 } from "./test-support/fixtures.js";
import { call, setup, signed } from "./test-support/testkit.js";

const NET = "testnet" as const;

test("withdrawing an approval writes its own event, and not a second 'ready'", async () => {
  const { world, pool, store } = setup({ refreshSeconds: 0 });
  const [a, b, c] = world.keys as [Keypair, Keypair, Keypair];
  const { proposal, draft } = world.smartDraft();
  await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  for (const k of [b, c]) {
    await call(pool, "POST", `/v1/proposals/${proposal.id}/approvals`, {
      session: world.smartSession(proposal, k),
    });
  }
  const id = { id: proposal.id, network: NET, treasury: proposal.treasury };
  const out = await call(pool, "POST", `/v1/proposals/${proposal.id}/withdraw`, {
    signer: world.signerIdOf(b),
    ...signed("withdraw", id, b),
  });
  assert.equal(out.status, 200, JSON.stringify(out.json));
  const log = await store.listEvents({ network: NET, treasury: proposal.treasury, limit: 50 });
  assert.deepEqual(log.map((e) => e.type).reverse(), [
    "proposal.created",
    "approval.added",
    "approval.added",
    "proposal.ready",
    "approval.withdrawn",
  ]);
  const gone = log[0] as PoolEvent;
  assert.equal(gone.approvals?.have, 1);
  assert.match(sentence(gone), /an approval was withdrawn/);
  assert.match(sentence(gone), /still be used until the proposal expires/);
});

function fiveEvents() {
  const world = makeWorld();
  const store = new SqliteStore(":memory:");
  const clock = { t: T0 };
  const ctx = makeContext({ store, chain: world.chain, now: () => clock.t });
  const pool = createPool({ store, chain: world.chain, now: () => clock.t, autoDeliver: false });
  return { world, store, ctx, pool, clock };
}

async function fill(n: number) {
  const k = fiveEvents();
  const [a, b, c] = k.world.keys as [Keypair, Keypair, Keypair];
  const { proposal, draft } = k.world.smartDraft();
  await call(k.pool, "POST", "/v1/proposals", { draft, proof: k.world.proof(proposal, a) });
  for (const key of [b, c]) {
    await call(k.pool, "POST", `/v1/proposals/${proposal.id}/approvals`, {
      session: k.world.smartSession(proposal, key),
    });
  }
  const hash = "ab".repeat(32);
  k.world.chain.outcomes.set(hash, { state: "executed", ledger: 9 });
  await call(k.pool, "POST", `/v1/proposals/${proposal.id}/executions`, { chunk: 0, txHash: hash });
  const all = await k.store.listEvents({ network: NET, treasury: proposal.treasury, limit: 50 });
  assert.equal(all.length, n);
  return { ...k, treasury: proposal.treasury };
}

const ask = async (ctx: ReturnType<typeof makeContext>, treasury: string, query: string) => {
  const url = new URL(`http://pool.test/v1/treasuries/${treasury}/events${query}`);
  try {
    const res = await events(ctx, new Request(url), treasury, url);
    return { status: res.status, json: (await res.json()) as { items: PoolEvent[] } };
  } catch (e) {
    if (e instanceof PoolError) return { status: e.status, json: { items: [] as PoolEvent[] } };
    throw e;
  }
};

test("events after a cursor come oldest first, a page at a time, so a poller misses none", async () => {
  const { ctx, treasury } = await fill(5);
  const newest = await ask(ctx, treasury, "?limit=2");
  assert.deepEqual(
    newest.json.items.map((e) => e.seq),
    [5, 4],
    "without a cursor: newest first",
  );
  const seen: number[] = [];
  let cursor = 0;
  for (let page = 0; page < 10; page++) {
    const got = (await ask(ctx, treasury, `?after=${cursor}&limit=2`)).json.items;
    if (got.length === 0) break;
    seen.push(...got.map((e) => e.seq));
    cursor = got.at(-1)?.seq ?? cursor;
  }
  assert.deepEqual(seen, [1, 2, 3, 4, 5]);
  assert.deepEqual((await ask(ctx, treasury, "?after=5")).json.items, []);
  for (const bad of ["?after=-1", "?after=x", "?after=1.5", "?limit=0", "?limit=101", "?limit=x"]) {
    assert.equal((await ask(ctx, treasury, bad)).status, 400, bad);
  }
});

test("the client follows the cursor: new events after the last one seen, none repeated", async () => {
  const { ctx, treasury, store, world } = await fill(5);
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(String(input));
    const m = /\/v1\/treasuries\/([^/]+)\/events$/.exec(url.pathname);
    if (!m) return new Response("{}", { status: 404 });
    const r = await ask(ctx, m[1] as string, url.search);
    return new Response(JSON.stringify(r.json), { status: r.status });
  };
  const client = new PoolClient({ baseUrl: "http://pool.test", fetch: fetchImpl, chain: false });
  const first = await client.events(treasury, { limit: 3 });
  assert.deepEqual(
    first.items.map((e) => e.seq),
    [5, 4, 3],
  );
  const cursor = first.items.reduce((m, e) => Math.max(m, e.seq), 0);
  assert.deepEqual((await client.events(treasury, { after: cursor })).items, []);
  // Eight more events land between two polls: every one of them is returned, not only the newest.
  for (let i = 0; i < 8; i++) {
    const { proposal } = world.smartDraft(T0 + 100 + i);
    await store.put(
      { proposal, proof: world.proof(proposal, world.keys[0] as Keypair), updatedAt: T0 + 100 + i },
      null,
    );
  }
  const more = await client.events(treasury, { after: cursor, limit: 100 });
  assert.equal(more.items.length, 8);
  assert.deepEqual(
    more.items.map((e) => e.seq),
    [6, 7, 8, 9, 10, 11, 12, 13],
  );
});

// ---------------------------------------------------------------- the feed's ETag

test("two commits that land out of order change the feed's ETag", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-feed-"));
  try {
    const path = join(dir, "pool.sqlite");
    const world = makeWorld();
    const store = new SqliteStore(path);
    const pool = createPool({
      store,
      chain: world.chain,
      now: () => T0,
      autoDeliver: false,
    });
    const [a] = world.keys as [Keypair];
    const { proposal, draft } = world.smartDraft();
    await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
    const feedPath = `/v1/treasuries/${proposal.treasury}/feed.atom`;
    const first = await pool.handle(new Request(`http://pool.test${feedPath}`));
    const etag = first.headers.get("etag") ?? "";
    assert.equal(first.status, 200);
    const same = await pool.handle(
      new Request(`http://pool.test${feedPath}`, { headers: { "if-none-match": etag } }),
    );
    assert.equal(same.status, 304);

    // A commit with a lower sequence number becomes visible after one with a higher number: the
    // highest number is the same as before, only the count tells the feed changed.
    const raw = new DatabaseSync(path);
    raw
      .prepare(
        "insert into events (seq, id, network, treasury, proposal, type, at, data) values (0, ?, ?, ?, ?, 'proposal.expired', ?, ?)",
      )
      .run(
        "e".repeat(32),
        NET,
        proposal.treasury,
        proposal.id,
        T0 + 1,
        JSON.stringify({ short: proposal.id.slice(0, 8) }),
      );
    raw.close();
    const after = await pool.handle(
      new Request(`http://pool.test${feedPath}`, { headers: { "if-none-match": etag } }),
    );
    assert.equal(after.status, 200, "a stale tag no longer matches");
    assert.notEqual(after.headers.get("etag"), etag);
    assert.match(await after.text(), /expired/);
    await store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
