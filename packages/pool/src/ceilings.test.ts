import assert from "node:assert/strict";
import { test } from "node:test";
import { settleChunk } from "@motion-carried/core";
import { LargestProposal } from "./store-rows.js";
import { T0 } from "./test-support/fixtures.js";
import { call, setup } from "./test-support/testkit.js";

const HASH = "ab".repeat(32);

test("proposals that paid do not count toward a treasury's stored cap, so a busy honest treasury never reaches it by paying", async () => {
  const { world, pool, store } = setup({
    storedPerTreasury: 1,
    createsPerTreasuryPerHour: 50,
    createsPerCreatorPerHour: 50,
  });
  const a = world.keys[0];
  assert.ok(a);
  const first = world.smartDraft(T0);
  assert.equal(
    (
      await call(pool, "POST", "/v1/proposals", {
        draft: first.draft,
        proof: world.proof(first.proposal, a),
      })
    ).status,
    201,
  );
  const stored = await store.get(first.proposal.id);
  assert.ok(stored);
  await store.put(
    {
      proposal: settleChunk(stored.proposal, 0, { ok: true, txHash: HASH, ledger: 5 }, T0 + 1),
      proof: stored.proof,
      updatedAt: T0 + 1,
    },
    stored.version,
  );
  assert.equal(await store.countStored("testnet", first.proposal.treasury), 0);
  assert.equal(await store.countPaid("testnet", first.proposal.treasury), 1);
  const second = world.smartDraft(T0 + 2);
  const made = await call(pool, "POST", "/v1/proposals", {
    draft: second.draft,
    proof: world.proof(second.proposal, a),
  });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  // A proposal that paid nothing still counts.
  const third = world.smartDraft(T0 + 3);
  const refused = await call(pool, "POST", "/v1/proposals", {
    draft: third.draft,
    proof: world.proof(third.proposal, a),
  });
  assert.equal(refused.status, 409, JSON.stringify(refused.json));
});

test("the last share of the pool's room is kept for treasuries that paid something or have books, so strangers cannot fill it for everyone", async () => {
  // Ten places, a fifth of them reserved: a treasury that never paid anything is refused from the ninth on.
  const { world, pool, store } = setup({
    maxProposals: 10,
    reservedShare: 0.2,
    createsPerTreasuryPerHour: 100,
    createsPerCreatorPerHour: 100,
    createsPerIpPerHour: 100,
    openPerTreasury: 100,
    storedPerTreasury: 100,
  });
  const a = world.keys[0];
  assert.ok(a);
  const make = (i: number) => {
    const d = world.smartDraft(T0 + i);
    return call(pool, "POST", "/v1/proposals", {
      draft: d.draft,
      proof: world.proof(d.proposal, a),
    });
  };
  for (let i = 0; i < 8; i++) assert.equal((await make(i)).status, 201, `proposal ${i}`);
  const refused = await make(8);
  assert.equal(refused.status, 429, JSON.stringify(refused.json));
  assert.match(refused.json.error.message, /keeps the rest of its room/);

  // The same treasury, once something it proposed has paid, is let in to the last places.
  const one = await store.get(world.smartDraft(T0).proposal.id);
  assert.ok(one);
  await store.put(
    {
      proposal: settleChunk(one.proposal, 0, { ok: true, txHash: HASH, ledger: 5 }, T0 + 1),
      proof: one.proof,
      updatedAt: T0 + 1,
    },
    one.version,
  );
  assert.equal((await make(8)).status, 201);
  assert.equal((await make(9)).status, 201);
  assert.equal((await make(10)).status, 429, "the whole pool is still full at ten");
});

test("the storage ceiling is counted in bytes: a full database takes no new proposal, and one that is nearly full keeps the rest for treasuries the pool has a reason to keep", async () => {
  const probe = setup();
  const used = (await probe.store.footprint()).databaseBytes ?? 0;
  assert.ok(used > 0);
  const attempt = async (maxDatabaseBytes: number) => {
    const { world, pool } = setup({ maxDatabaseBytes });
    const a = world.keys[0];
    assert.ok(a);
    const d = world.smartDraft(T0);
    return call(pool, "POST", "/v1/proposals", {
      draft: d.draft,
      proof: world.proof(d.proposal, a),
    });
  };
  const full = await attempt(used);
  assert.equal(full.status, 429, JSON.stringify(full.json));
  assert.match(full.json.error.message, /storage is full/);
  const nearly = await attempt(used + 1);
  assert.equal(nearly.status, 429, JSON.stringify(nearly.json));
  assert.match(nearly.json.error.message, /storage is nearly full/);
  assert.equal((await attempt(used * 10)).status, 201, "room enough");
});

test("the largest stored proposal is read from the table at most once an hour; every write raises it at once", async () => {
  let now = 0;
  const largest = new LargestProposal(3_600_000, () => now);
  let scans = 0;
  const scan = () => {
    scans += 1;
    return 500;
  };
  assert.equal(await largest.read(scan), 500);
  assert.equal(await largest.read(scan), 500);
  assert.equal(scans, 1, "the second ask read nothing");
  largest.saw(900);
  assert.equal(await largest.read(scan), 900, "a write is seen at once");
  now += 3_600_001;
  assert.equal(await largest.read(scan), 500, "an hour later the table says what is there now");
  assert.equal(scans, 2);
});
