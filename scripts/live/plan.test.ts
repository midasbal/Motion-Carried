import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FAUCET_GRANT,
  FULL_PLAN_XLM,
  NEEDS,
  PLAN,
  PLAN_CEILING,
  planCount,
  planFor,
  planTotal,
  ROOT_KEEPS,
  submitInHalves,
} from "./plan.js";

test("the full funding plan fits the faucet grant with room for the root's reserve and fees", () => {
  assert.ok(planTotal() <= PLAN_CEILING, `the plan asks for ${planTotal()} XLM`);
  assert.equal(
    planTotal(),
    FULL_PLAN_XLM,
    "the README and AGENTS.md state this total: change them with the plan",
  );
  assert.ok(planTotal() + ROOT_KEEPS <= FAUCET_GRANT);
  assert.ok(PLAN_CEILING + ROOT_KEEPS <= FAUCET_GRANT, "the ceiling leaves the root its own needs");
  // The create-and-govern set's helper key spends 44 XLM and fees: one small account is enough.
  assert.deepEqual(NEEDS.govern, { small: 1, standard: 0, medium: 0, large: 0 });
  // The authority set turns its one funded account into the treasury and makes the fee payer from it.
  assert.deepEqual(NEEDS.authority, { small: 1, standard: 0, medium: 0, large: 0 });
  // The web set turns its one funded account into the treasury and creates the two payees from it.
  assert.deepEqual(NEEDS.web, { small: 1, standard: 0, medium: 0, large: 0 });
  // The signing pages' set makes its smart treasury, a classic account and two payees from one account.
  assert.deepEqual(NEEDS["web-sign"], { small: 1, standard: 0, medium: 0, large: 0 });
  // The proposing page's set makes a smart and a classic treasury and five payees from one account.
  assert.deepEqual(NEEDS["web-propose"], { small: 1, standard: 0, medium: 0, large: 0 });
  // One creating transaction holds at most 100 operations; the plan may need two, the code splits.
  assert.ok(planCount(PLAN) > 0);
});

test("a subset of sets is planned from the sets' own needs", () => {
  const one = planFor(["batch"]);
  assert.deepEqual(one, { small: 0, standard: 0, medium: 0, large: 1 });
  assert.equal(planFor(["nope"]).small, 0);
  // The story set borrows claims of the other sets: a full run leaves it out.
  assert.equal(
    planCount(planFor(Object.keys(NEEDS).filter((n) => n !== "story"))),
    planCount(PLAN),
  );
});

test("a rejected batch is split until what fits is made, and nothing throws", async () => {
  // A root with 10 units; each item costs 3, so at most 3 items can ever be made.
  let balance = 10;
  const items = [1, 2, 3, 4, 5, 6];
  const made = await submitInHalves(
    items,
    async (batch) => {
      const cost = batch.length * 3;
      if (cost > balance) throw new Error("op_underfunded");
      balance -= cost;
    },
    { budget: 12 },
  );
  assert.equal(made.length, 3);
  assert.equal(balance, 1);
});

test("a dead network ends the loop at the budget instead of looping", async () => {
  let tries = 0;
  const made = await submitInHalves(
    Array.from({ length: 50 }, (_, i) => i),
    async () => {
      tries++;
      throw new Error("fetch failed");
    },
    { budget: 12 },
  );
  assert.equal(made.length, 0);
  assert.equal(tries, 12);
});

test("a failure that says the network is not answering ends the loop, and the rest is not tried", async () => {
  let tries = 0;
  const made = await submitInHalves(
    Array.from({ length: 50 }, (_, i) => i),
    async () => {
      tries++;
      throw new Error("outcome unknown");
    },
    { budget: 12, giveUp: (e) => /unknown/.test(String(e)) },
  );
  assert.equal(made.length, 0);
  assert.equal(tries, 1, "one batch was tried and no half of it");
});

test("the ledger wait ends with a plain sentence when the network stops closing ledgers", async () => {
  const { waitForLedgerPast } = await import("./support.js");
  let ledger = 100;
  await waitForLedgerPast(102, { latest: async () => ledger++, pollMs: 1, maxMs: 1000 });
  await assert.rejects(
    waitForLedgerPast(500, { latest: async () => 100, pollMs: 1, maxMs: 30 }),
    /did not pass 500 within 0 minutes: the network may have stopped closing ledgers/,
  );
});

test("a script run alone names its set as the demo does, so a claim has one id everywhere", async () => {
  const { setNameOfFile } = await import("./support.js");
  assert.equal(setNameOfFile("check-fix"), "checkfix");
  assert.equal(setNameOfFile("safe-treasury"), "safe");
  assert.equal(setNameOfFile("govern"), "govern");
});
