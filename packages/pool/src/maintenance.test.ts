import assert from "node:assert/strict";
import { Agent, request } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { POOL_LIMITS } from "@motion-carried/core";
import { createPool } from "./handlers.js";
import { listen, stopListening } from "./http.js";
import { SqliteStore } from "./sqlite.js";
import { makeWorld, T0 } from "./test-support/fixtures.js";
import { call, setup } from "./test-support/testkit.js";
import { TtlMap } from "./ttl-map.js";

// ---------------------------------------------------------------- the sweep

async function openProposals(
  world: ReturnType<typeof setup>["world"],
  pool: ReturnType<typeof setup>["pool"],
  n: number,
) {
  const a = world.keys[0];
  assert.ok(a);
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const d = world.smartDraft(T0 + i);
    const r = await call(pool, "POST", "/v1/proposals", {
      draft: d.draft,
      proof: world.proof(d.proposal, a),
    });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    ids.push(d.proposal.id);
  }
  return ids;
}

test("the sweep clears what is old before it checks anything, so a long pass can never keep the pool from freeing space", async () => {
  const { world, pool, clock, store } = setup({
    sweepSeconds: 0,
    createsPerTreasuryPerHour: 50,
    createsPerCreatorPerHour: 50,
  });
  await openProposals(world, pool, 4);
  world.chain.ledgerNow = world.smartChunk.expiryLedger + 1;
  const first = await pool.sweep();
  assert.equal(first.partial, true, "a pass of zero seconds stops after one proposal");
  assert.equal(first.checked, 1);
  assert.equal((await store.stats()).open, 3, "one proposal was checked and expired");
  clock.t += 31 * 24 * 3600;
  const second = await pool.sweep();
  assert.equal(second.deleted, 1, "what ended long ago is deleted before any proposal is checked");
  assert.equal(second.checked, 1);
  assert.equal((await store.stats()).proposals, 3);
});

test("a time-limited sweep resumes after the last proposal it checked, and starts over at the end", async () => {
  const { world, pool, store } = setup({
    sweepSeconds: 0,
    createsPerTreasuryPerHour: 50,
    createsPerCreatorPerHour: 50,
  });
  await openProposals(world, pool, 3);
  const order = (await store.listOpen(10)).map((s) => s.proposal.id);
  const afters: (string | undefined)[] = [];
  const listOpen = store.listOpen.bind(store);
  store.listOpen = async (limit, after) => {
    afters.push(after?.id);
    return listOpen(limit, after);
  };
  for (let i = 0; i < 5; i++) await pool.sweep();
  assert.deepEqual(afters, [undefined, order[0], order[1], order[2], undefined]);
});

test("two sweeps at once do not overlap", async () => {
  const { world, pool } = setup();
  await openProposals(world, pool, 1);
  const [a, b] = await Promise.all([pool.sweep(), pool.sweep()]);
  assert.equal([a, b].filter((r) => r.skipped).length, 1);
});

// ---------------------------------------------------------------- the TTL map

test("a TTL map forgets entries after their time and never holds more than its cap", () => {
  let t = 1000;
  const m = new TtlMap(60, 3, () => t);
  m.set("a", 1000);
  assert.equal(m.fresh("a"), true);
  t += 61;
  assert.equal(m.fresh("a"), false);
  for (const k of ["b", "c", "d", "e"]) {
    t += 1;
    m.set(k, t);
  }
  assert.ok(m.size <= 3, `holds ${m.size} entries`);
  assert.equal(m.fresh("e"), true, "the newest entry stays");
  assert.equal(m.fresh("b"), false, "the oldest one went");
});

// ---------------------------------------------------------------- the HTTP edge

test("a request that announces a body above the limit is refused before any of it is read, even if nothing follows", async () => {
  const world = makeWorld();
  const pool = createPool({
    store: new SqliteStore(":memory:"),
    chain: world.chain,
    autoDeliver: false,
  });
  const { server, url } = await listen(pool, { port: 0 });
  const port = Number(new URL(url).port);
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port,
          method: "POST",
          path: "/v1/proposals",
          headers: {
            "content-type": "application/json",
            "content-length": String(POOL_LIMITS.bodyBytes + 1),
          },
        },
        (res) => resolve(res.statusCode ?? 0),
      );
      req.on("error", reject);
      req.flushHeaders();
      setTimeout(() => reject(new Error("no answer without a body")), 3000).unref();
    });
    assert.equal(status, 413);
  } finally {
    await stopListening(server, 500);
  }
});

test("the server's own timeouts are short, and stopping closes idle connections", async () => {
  const world = makeWorld();
  const pool = createPool({
    store: new SqliteStore(":memory:"),
    chain: world.chain,
    autoDeliver: false,
  });
  const { server } = await listen(pool, { port: 0 });
  assert.ok(server.requestTimeout > 0 && server.requestTimeout <= 120_000);
  assert.ok(server.headersTimeout > 0 && server.headersTimeout <= 60_000);
  const started = Date.now();
  // A keep-alive connection that is idle: stopping must not wait for it.
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path: "/v1/health",
        agent: new Agent({ keepAlive: true }),
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve());
      },
    );
    req.end();
  });
  await stopListening(server, 5000);
  assert.ok(Date.now() - started < 3000, "stopped without waiting for the idle connection");
});

// ---------------------------------------------------------------- a transaction too old to be confirmed

test("a hint about a transaction older than what the network keeps says it cannot be confirmed instead of asking again", async () => {
  const { world, pool } = setup();
  const [a, b, c] = world.keys;
  assert.ok(a && b && c);
  const { proposal, draft } = world.smartDraft();
  await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  for (const k of [b, c]) {
    await call(pool, "POST", `/v1/proposals/${proposal.id}/approvals`, {
      session: world.smartSession(proposal, k),
    });
  }
  const hash = "cd".repeat(32);
  world.chain.outcomes.set(hash, {
    state: "pending",
    oldestLedger: world.smartChunk.expiryLedger + 10,
  });
  const old = await call(pool, "POST", `/v1/proposals/${proposal.id}/executions`, {
    chunk: 0,
    txHash: hash,
  });
  assert.equal(old.status, 202, JSON.stringify(old.json));
  assert.equal(old.json.settled, false);
  assert.match(old.json.reason, /older than what the network's RPC keeps/);

  const fresh = "ef".repeat(32);
  world.chain.outcomes.set(fresh, { state: "pending", oldestLedger: 1 });
  const soon = await call(pool, "POST", `/v1/proposals/${proposal.id}/executions`, {
    chunk: 0,
    txHash: fresh,
  });
  assert.match(soon.json.reason, /ask again in a few seconds/);
});
