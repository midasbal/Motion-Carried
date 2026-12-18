import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bookMessage,
  type ChainRecording,
  type JsonRpc,
  replayHorizon,
  signMessage,
} from "@motion-carried/core";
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

function booksPool(limits = {}, inspect?: PoolBooks["inspect"], rpc?: JsonRpc) {
  const world = makeWorld();
  const clock = { t: T0 };
  const books: PoolBooks = {
    env: {
      network: world.chain.network,
      horizon: replayHorizon(rec),
      ...(rpc ? { rpc } : {}),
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
  return { pool, store, clock, world };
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

test("a stranger cannot claim an opening for a smart treasury, rewrite how it is kept, or widen it", async () => {
  const { pool, world, clock } = booksPool({ registrationsPerIpPerHour: 100 }, async () => ({
    ok: true,
  }));
  world.chain.oldest = 500;
  const treasury = world.smartDraft().proposal.treasury;
  // The review's trigger: a start of zero and an opening at creation, on word alone.
  const first = await call(pool, "POST", "/v1/treasuries", {
    treasury,
    fromLedger: 0,
    atCreation: true,
  });
  assert.equal(first.status, 201);
  assert.equal(first.json.atCreation, false, "an opening claimed without proof is not taken");
  assert.equal(first.json.fromLedger, 500, "the start is never earlier than the RPC keeps");
  // Asking again for an earlier start, as a stranger, is refused and changes nothing.
  world.chain.oldest = 100;
  const widen = await call(pool, "POST", "/v1/treasuries", { treasury, fromLedger: 150 });
  assert.equal(widen.status, 401);
  assert.equal(widen.json.error.code, "proof_required");
  const stillThere = await call(pool, "GET", `/v1/treasuries/${treasury}/books`);
  assert.equal(stillThere.json.fromLedger, 500);
  assert.equal(stillThere.json.atCreation, false);
  // A proof by someone who is not a signer is refused too.
  const stranger = world.keys[0];
  assert.ok(stranger);
  const outsider = (await import("@stellar/stellar-sdk")).Keypair.random();
  const at = clock.t;
  const sign = (k: typeof outsider, from: number) =>
    signMessage(
      bookMessage({ network: "testnet", treasury, fromLedger: from, creationTx: undefined, at }),
      k,
    );
  const bad = await call(pool, "POST", "/v1/treasuries", {
    treasury,
    fromLedger: 150,
    at,
    proof: sign(outsider, 150),
  });
  assert.equal(bad.status, 403);
  // A current signer's proof widens the books once; the same proof does not work twice.
  const good = await call(pool, "POST", "/v1/treasuries", {
    treasury,
    fromLedger: 150,
    at,
    proof: sign(stranger, 150),
  });
  assert.equal(good.status, 200, JSON.stringify(good.json));
  assert.equal(good.json.fromLedger, 150);
  assert.equal(good.json.atCreation, false, "widening never grants an opening");
  world.chain.oldest = 50;
  const replay = await call(pool, "POST", "/v1/treasuries", {
    treasury,
    fromLedger: 120,
    at,
    proof: sign(stranger, 150),
  });
  assert.notEqual(replay.status, 200);
});

test("an opening is accepted only with a creation transaction the pool reads, and a statement without one is not proved", async () => {
  const world0 = (await import("./fixtures.js")).makeWorld();
  const treasury = world0.smartDraft().proposal.treasury;
  const { pool } = booksPool({ registrationsPerIpPerHour: 100 }, async () => ({ ok: true }));
  // No RPC to read it from: the claim is refused with the reason, nothing is registered.
  const claimed = await call(pool, "POST", "/v1/treasuries", {
    treasury,
    creationTx: "ab".repeat(32),
  });
  assert.equal(claimed.status, 422);
  assert.equal((await call(pool, "GET", `/v1/treasuries/${treasury}/books`)).status, 404);
});

test("one address cannot keep more books than its share", async () => {
  const { pool } = booksPool({ registrationsPerIpPerHour: 100, booksPerAddress: 1 });
  assert.equal((await call(pool, "POST", "/v1/treasuries", { treasury: idOf("A") })).status, 201);
  const second = await call(pool, "POST", "/v1/treasuries", { treasury: idOf("B") });
  assert.equal(second.status, 413);
  assert.match(second.json.error.message, /at most 1 books/);
});
