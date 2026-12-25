import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { call, setup } from "./test-support/testkit.js";

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A chain read that waits until the test lets it go. */
function gate(): { open: () => void; wait: Promise<void> } {
  let open = (): void => {};
  const wait = new Promise<void>((r) => {
    open = r;
  });
  return { open, wait };
}

test("a read of an open proposal waits a few seconds for the chain, answers the stored copy, and the late look still lands", async () => {
  const { world, pool, store, clock } = setup({ refreshSeconds: 0, refreshWaitSeconds: 0.05 });
  const a = world.keys[0];
  assert.ok(a);
  const { proposal, draft } = world.smartDraft();
  const posted = await call(pool, "POST", "/v1/proposals", {
    draft,
    proof: world.proof(proposal, a),
  });
  assert.equal(posted.status, 201);
  const before = posted.json.version;
  clock.t += 5;

  // The node is slow: the look at the chain finds the proposal expired, but only after the answer.
  const slow = gate();
  const realState = world.chain.state.bind(world.chain);
  world.chain.state = async (...args) => {
    await slow.wait;
    return realState(...args);
  };
  world.chain.ledgerNow = world.smartChunk.expiryLedger + 1;

  const started = Date.now();
  const read = await call(pool, "GET", `/v1/proposals/${proposal.id}`);
  assert.ok(Date.now() - started < 2000, "the read did not wait for the slow chain");
  assert.equal(read.status, 200);
  assert.equal(read.json.proposal.status, "collecting", "the stored copy is the same document");
  assert.equal(read.json.version, before);

  // Now the chain answers: the write lands after the answer was given.
  slow.open();
  for (let i = 0; i < 50 && (await store.get(proposal.id))?.proposal.status !== "expired"; i++) {
    await pause(20);
  }
  assert.equal((await store.get(proposal.id))?.proposal.status, "expired");
});

test("a late look that fails is logged once and never reaches the reader", async (t: TestContext) => {
  const logged: string[] = [];
  t.mock.method(console, "error", (...a: unknown[]) => logged.push(a.join(" ")));
  const { world, pool, clock } = setup({ refreshSeconds: 0, refreshWaitSeconds: 0.03 });
  const a = world.keys[0];
  assert.ok(a);
  const { proposal, draft } = world.smartDraft();
  await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  clock.t += 5;
  world.chain.state = async () => {
    await pause(120);
    throw new RangeError("a fault after the answer");
  };
  const read = await call(pool, "GET", `/v1/proposals/${proposal.id}`);
  assert.equal(read.status, 200);
  await pause(300);
  const late = logged.filter((l) => l.includes("a late look at the chain failed"));
  assert.equal(late.length, 1, logged.join("\n"));
});

test("a look that finishes in time is answered as before", async () => {
  const { world, pool, clock } = setup({ refreshSeconds: 0, refreshWaitSeconds: 5 });
  const a = world.keys[0];
  assert.ok(a);
  const { proposal, draft } = world.smartDraft();
  await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  clock.t += 5;
  world.chain.ledgerNow = world.smartChunk.expiryLedger + 1;
  const read = await call(pool, "GET", `/v1/proposals/${proposal.id}`);
  assert.equal(read.json.proposal.status, "expired");
});
