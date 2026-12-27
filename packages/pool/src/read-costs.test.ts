import assert from "node:assert/strict";
import { test } from "node:test";
import { AccountNotFound, type TreasuryState } from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import { ACCOUNT_NOT_FOUND_KEEP_MS, stateCache } from "./chain.js";
import { booksPool } from "./test-support/books-pool.js";
import { call, setup, signed } from "./test-support/testkit.js";

test("an account the network does not have is remembered for half a minute and then asked about again", async () => {
  let now = 0;
  let reads = 0;
  const cache = stateCache(
    async () => {
      reads += 1;
      throw new AccountNotFound("GABC", "classic");
    },
    { ttlMs: 5000, clock: () => now },
  );
  await assert.rejects(cache.state("classic", "GABC"), AccountNotFound);
  await Promise.resolve();
  now += 20_000;
  assert.equal(cache.cached("classic", "GABC"), true, "held past the usual 5 seconds");
  await assert.rejects(cache.state("classic", "GABC"), AccountNotFound);
  assert.equal(reads, 1, "the second ask cost no read");
  now += ACCOUNT_NOT_FOUND_KEEP_MS;
  assert.equal(cache.cached("classic", "GABC"), false, "forgotten once the half minute is over");
  const good = stateCache(async () => ({}) as TreasuryState, { ttlMs: 5000, clock: () => now });
  await good.state("classic", "GABC");
  now += 6000;
  assert.equal(good.cached("classic", "GABC"), false, "a real state is still kept only 5 seconds");
});

test("an address that keeps sending changes for accounts that do not exist is stopped, with the same error until then", async () => {
  const { world, pool } = setup({ strangerProofsPerIpPerMinute: 3 });
  const [a] = world.keys as [Keypair];
  const { proposal, draft } = world.smartDraft();
  await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  const id = { id: proposal.id, network: "testnet" as const, treasury: proposal.treasury };
  const cancel = `/v1/proposals/${proposal.id}/cancel`;
  let reads = 0;
  world.chain.state = async () => {
    reads += 1;
    throw new AccountNotFound(proposal.treasury, "smart");
  };
  const other = (): ReturnType<typeof signed> => signed("cancel", id, Keypair.random());
  for (let i = 0; i < 3; i++) {
    const r = await call(pool, "POST", cancel, other());
    assert.equal(r.status, 404, JSON.stringify(r.json));
    assert.equal(r.json.error.code, "not_found");
  }
  assert.equal(reads, 3);
  const stopped = await call(pool, "POST", cancel, other());
  assert.equal(stopped.status, 429);
  assert.equal(stopped.json.error.code, "rate_limited");
  assert.equal(reads, 3, "no read was spent on the fourth");
});

test("asking again for a book the pool keeps, with no creation proof and no start, reads nothing from the chain", async () => {
  const { pool, world } = booksPool({ registrationsPerIpPerHour: 100 }, async () => ({ ok: true }));
  const treasury = world.smartDraft().proposal.treasury;
  assert.equal((await call(pool, "POST", "/v1/treasuries", { treasury })).status, 200);
  let reads = 0;
  const ledger = world.chain.ledger.bind(world.chain);
  world.chain.ledger = async () => {
    reads += 1;
    return ledger();
  };
  const oldest = world.chain.oldestLedger.bind(world.chain);
  world.chain.oldestLedger = async () => {
    reads += 1;
    return oldest();
  };
  const again = await call(pool, "POST", "/v1/treasuries", { treasury });
  assert.equal(again.status, 200);
  assert.deepEqual(again.json, { treasury, kept: true });
  assert.equal(reads, 0, "the chain was not read");
  // With a start asked for, the pool does read the chain, as before.
  await call(pool, "POST", "/v1/treasuries", { treasury, fromLedger: 5 });
  assert.ok(reads > 0, "a request that could change the book still reads the chain");
});

test("a health read that failed is not repeated for 10 seconds, and requests that arrive together share one read", async () => {
  const { world, pool, clock } = setup();
  let reads = 0;
  world.chain.ledger = async () => {
    reads += 1;
    await new Promise((r) => setTimeout(r, 5));
    throw new TypeError("fetch failed");
  };
  const together = await Promise.all([1, 2, 3, 4].map(() => call(pool, "GET", "/v1/health")));
  for (const r of together) {
    assert.equal(r.status, 200);
    assert.equal(r.json.ledger, undefined);
  }
  assert.equal(reads, 1, "four requests at once read the chain once");
  await call(pool, "GET", "/v1/health");
  assert.equal(reads, 1, "the failure is kept");
  clock.t += 11;
  await call(pool, "GET", "/v1/health");
  assert.equal(reads, 2, "and asked again after 10 seconds");
});
