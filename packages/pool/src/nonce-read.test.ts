import assert from "node:assert/strict";
import { test } from "node:test";
import { refreshCost } from "./context.js";
import { RateLimiter } from "./limits.js";
import { T0 } from "./test-support/fixtures.js";
import { call, setup } from "./test-support/testkit.js";

test("the pool reads the nonces of a proposal's chunks in one read, not one read for each chunk", async () => {
  const { world, pool } = setup({ refreshSeconds: 0 });
  const [a, b] = world.keys;
  assert.ok(a && b);
  const smart = world.smartDraft(T0 + 5);
  await call(pool, "POST", "/v1/proposals", {
    draft: smart.draft,
    proof: world.proof(smart.proposal, a),
  });
  await call(pool, "POST", `/v1/proposals/${smart.proposal.id}/approvals`, {
    session: world.smartSession(smart.proposal, b),
  });
  world.chain.nonceBatches = 0;
  world.chain.nonceSingles = 0;
  await pool.sweep();
  assert.equal(world.chain.nonceBatches, 1, "one read for the proposal");
  assert.equal(world.chain.nonceSingles, 0, "and none for a chunk alone");
});

test("a request is charged by what it costs: a proposal with many chunks that have not run costs more of the budget than one chunk", () => {
  const chunks = (n: number) => ({
    chunks: Array.from({ length: n }, () => ({ state: "pending" })),
  });
  assert.equal(refreshCost(chunks(1)), 1);
  assert.equal(refreshCost(chunks(9)), 1);
  assert.equal(refreshCost(chunks(10)), 2);
  assert.equal(refreshCost(chunks(95)), 10);
  assert.equal(refreshCost(chunks(500)), 10, "capped");
  assert.equal(refreshCost({ chunks: [{ state: "executed" }, { state: "pending" }] }), 1);
  // the budget counts it: a window of 20 allows two requests that cost ten each, and no third
  const limiter = new RateLimiter(20, 60, () => 0);
  assert.equal(limiter.hit("all", 10).ok, true);
  assert.equal(limiter.hit("all", 10).ok, true);
  assert.equal(limiter.hit("all", 1).ok, false);
});
