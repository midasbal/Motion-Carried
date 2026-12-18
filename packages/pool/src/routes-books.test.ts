import assert from "node:assert/strict";
import { test } from "node:test";
import { type ChainRecording, replayHorizon } from "@motion-carried/core";
import { loadFixture } from "@motion-carried/core/fixtures";
import type { PoolBooks } from "./books.js";
import { makeWorld, T0 } from "./fixtures.js";
import { createPool } from "./handlers.js";
import { SqliteStore } from "./sqlite.js";
import { call } from "./testkit.js";

const rec = loadFixture<ChainRecording & { accounts: Record<string, { label: string }> }>(
  "books-classic.json",
) as ChainRecording & { accounts: Record<string, { label: string }> };
const idOf = (label: string): string => {
  const hit = Object.entries(rec.accounts).find(([, v]) => v.label === label);
  if (!hit) throw new Error(`no ${label}`);
  return hit[0];
};

function booksPool(limits = {}, inspect?: PoolBooks["inspect"]) {
  const world = makeWorld();
  const clock = { t: T0 };
  const books: PoolBooks = {
    env: {
      network: world.chain.network,
      horizon: replayHorizon(rec),
      now: () => clock.t,
    },
    inspect:
      inspect ??
      (async (a) => (rec.accounts[a] ? { ok: true } : { ok: false, message: "no such account" })),
  };
  const store = new SqliteStore(":memory:");
  const pool = createPool({
    store,
    chain: world.chain,
    books,
    now: () => clock.t,
    limits,
    autoDeliver: false,
  });
  return { pool, store, clock };
}

test("registering a classic treasury keeps its books, and a second registration changes nothing", async () => {
  const { pool, clock } = booksPool();
  const id = idOf("B");
  const first = await call(pool, "POST", "/v1/treasuries", { treasury: id });
  assert.equal(first.status, 201);
  assert.equal(first.json.kind, "classic");
  assert.equal(first.json.throughLedger, 0);
  const again = await call(pool, "POST", "/v1/treasuries", { treasury: id, fromLedger: 5 });
  assert.equal(again.status, 200);

  clock.t += 100;
  const pass = await pool.index();
  assert.deepEqual(pass, { synced: 1, failed: 0 });

  const status = await call(pool, "GET", `/v1/treasuries/${id}/books`);
  assert.equal(status.status, 200);
  assert.ok(status.json.movements > 0);
  assert.equal(status.json.startsAtCreation, true);
  const etag = status.headers.get("etag") as string;
  const cached = await call(pool, "GET", `/v1/treasuries/${id}/books`, undefined, {
    "if-none-match": etag,
  });
  assert.equal(cached.status, 304);
});

test("movements come in pages that join up, and an asset filter narrows them", async () => {
  const { pool, clock } = booksPool();
  const id = idOf("B");
  await call(pool, "POST", "/v1/treasuries", { treasury: id });
  clock.t += 100;
  await pool.index();
  const all = await call(pool, "GET", `/v1/treasuries/${id}/movements`);
  assert.equal(all.status, 200);
  const total = all.json.items.length;
  assert.ok(total > 3);
  const seen: string[] = [];
  let after = "";
  for (let guard = 0; guard < 100; guard++) {
    const page = await call(
      pool,
      "GET",
      `/v1/treasuries/${id}/movements?limit=2${after ? `&after=${after}` : ""}`,
    );
    seen.push(...page.json.items.map((m: { id: string }) => m.id));
    if (!page.json.next) break;
    after = page.json.next;
  }
  assert.deepEqual(
    seen,
    all.json.items.map((m: { id: string }) => m.id),
  );
  const native = await call(pool, "GET", `/v1/treasuries/${id}/movements?asset=native`);
  assert.ok(native.json.items.every((m: { asset: string }) => m.asset === "native"));
  assert.equal((await call(pool, "GET", `/v1/treasuries/${id}/movements?limit=0`)).status, 400);
});

test("the statement is proved against the chain and carries an ETag that holds while nothing changes", async () => {
  const { pool, clock } = booksPool();
  const id = idOf("B");
  await call(pool, "POST", "/v1/treasuries", { treasury: id });
  clock.t += 100;
  await pool.index();
  const st = await call(pool, "GET", `/v1/treasuries/${id}/statement`);
  assert.equal(st.status, 200);
  assert.equal(st.json.proven, true);
  assert.equal(st.json.kind, "classic");
  const etag = st.headers.get("etag") as string;
  const again = await call(pool, "GET", `/v1/treasuries/${id}/statement`, undefined, {
    "if-none-match": etag,
  });
  assert.equal(again.status, 304);
});

test("registration refuses what it should: bad addresses, unknown accounts, a full pool, too many in an hour", async () => {
  const { pool } = booksPool({ maxTreasuries: 1, registrationsPerIpPerHour: 5 });
  assert.equal((await call(pool, "POST", "/v1/treasuries", { treasury: "nope" })).status, 400);
  assert.equal((await call(pool, "POST", "/v1/treasuries", {})).status, 400);
  const unknown = await call(pool, "POST", "/v1/treasuries", {
    treasury: "GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR",
  });
  assert.equal(unknown.status, 422);
  assert.equal((await call(pool, "POST", "/v1/treasuries", { treasury: idOf("A") })).status, 201);
  const full = await call(pool, "POST", "/v1/treasuries", { treasury: idOf("B") });
  assert.equal(full.status, 413);
  assert.match(full.json.error.message, /full/);

  const { pool: p2 } = booksPool({ registrationsPerIpPerHour: 1, maxTreasuries: 100 });
  assert.equal((await call(p2, "POST", "/v1/treasuries", { treasury: idOf("A") })).status, 201);
  assert.equal((await call(p2, "POST", "/v1/treasuries", { treasury: idOf("B") })).status, 429);
});

test("an unregistered treasury has no books to read, and a pool without a chain reader keeps none", async () => {
  const { pool } = booksPool();
  const id = idOf("B");
  for (const tail of ["books", "movements", "statement"]) {
    const r = await call(pool, "GET", `/v1/treasuries/${id}/${tail}`);
    assert.equal(r.status, 404, tail);
  }
  const world = makeWorld();
  const bare = createPool({ store: new SqliteStore(":memory:"), chain: world.chain });
  const r = await call(bare, "POST", "/v1/treasuries", { treasury: id });
  assert.equal(r.status, 404);
});
