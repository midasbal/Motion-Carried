import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { countFunded } from "./funded-count.js";
import {
  BASELINE_PRICES,
  creationKeyXlm,
  FAUCET_GRANT,
  FULL_PLAN_XLM,
  FULL_ROOTS,
  NEEDS,
  PLAN,
  PLAN_CEILING,
  type Prices,
  planCount,
  planFor,
  planTotal,
  priceLine,
  ROOT_KEEPS,
  SIZE_XLM,
  STANDALONE,
  sizeXlm,
  splitPlan,
  submitInHalves,
} from "./plan.js";

test("the full funding plan is shared among as few roots as fit the faucet grant, each with room for its reserve and fees", () => {
  const parts = splitPlan(PLAN);
  assert.equal(parts.length, FULL_ROOTS, "the README and AGENTS.md state the number of roots");
  assert.equal(
    planTotal(),
    FULL_PLAN_XLM,
    "the README and AGENTS.md state this total: change them with the plan",
  );
  assert.ok(planTotal() > PLAN_CEILING, "one root would do: FULL_ROOTS and the text are stale");
  // The parts add up to the plan exactly, and each fits one root.
  for (const size of ["small", "standard", "medium", "large", "creator"] as const) {
    assert.equal(
      parts.reduce((n, p) => n + p[size], 0),
      PLAN[size],
    );
  }
  for (const part of parts) {
    assert.ok(planTotal(part) <= PLAN_CEILING, `a root is asked for ${planTotal(part)} XLM`);
    assert.ok(planTotal(part) + ROOT_KEEPS <= FAUCET_GRANT);
  }
  assert.ok(PLAN_CEILING + ROOT_KEEPS <= FAUCET_GRANT, "the ceiling leaves the root its own needs");
  // The create-and-govern set's helper key spends 44 XLM and fees: one small account is enough.
  assert.deepEqual(NEEDS.govern, { small: 0, standard: 1, medium: 0, large: 0, creator: 0 });
  // The authority set turns its one funded account into the treasury and makes the fee payer from it.
  assert.deepEqual(NEEDS.authority, { small: 1, standard: 0, medium: 0, large: 0, creator: 0 });
  // The web set turns its one funded account into the treasury and creates the two payees from it.
  assert.deepEqual(NEEDS.web, { small: 1, standard: 0, medium: 0, large: 0, creator: 0 });
  // The signing pages' set makes its smart treasury, a classic account and two payees from one account.
  assert.deepEqual(NEEDS["web-sign"], { small: 0, standard: 1, medium: 0, large: 0, creator: 0 });
  // The proposing page's set makes a smart and a classic treasury and five payees from one account.
  assert.deepEqual(NEEDS["web-propose"], {
    small: 0,
    standard: 1,
    medium: 0,
    large: 0,
    creator: 0,
  });
  // The creation page's set makes a payee and an executing key from one account.
  assert.deepEqual(NEEDS["web-create"], { small: 0, standard: 1, medium: 0, large: 0, creator: 0 });
  // One creating transaction holds at most 100 operations; the plan may need two, the code splits.
  assert.ok(planCount(PLAN) > 0);
});

test("a plan that fits one root is one part, and an empty plan is one empty root", () => {
  assert.equal(splitPlan(planFor(["web"])).length, 1);
  assert.equal(splitPlan(planFor([])).length, 1);
  assert.equal(planCount(splitPlan(planFor([]))[0] as never), 0);
});

test("a subset of sets is planned from the sets' own needs", () => {
  const one = planFor(["batch"]);
  assert.deepEqual(one, { small: 0, standard: 0, medium: 0, large: 1, creator: 0 });
  assert.equal(planFor(["nope"]).small, 0);
  // The story set borrows claims of the other sets: a full run leaves it out.
  assert.equal(
    planCount(planFor(Object.keys(NEEDS).filter((n) => !STANDALONE.includes(n)))),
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

test("the accounts follow the prices measured: never below what their creations cost, and the roots follow the total", () => {
  const today: Prices = { deploy: 187.9, rent: 46.1 };
  const sizes = ["small", "standard", "medium", "large", "creator"] as const;
  // At the first prices nothing changes from the sizes the plan began with.
  for (const size of sizes) assert.equal(sizeXlm(size), SIZE_XLM[size]);
  // At today's prices an account is made with its own amount and what the creations it pays for cost above that.
  assert.equal(sizeXlm("small", today), 50, "a small account is a payee or a key, not a creator");
  assert.equal(
    creationKeyXlm(today),
    50 + Math.ceil(1.6 * 186.9),
    "a key made to create one treasury",
  );
  assert.equal(creationKeyXlm(), 50);
  assert.equal(sizeXlm("standard", today), 250 + Math.ceil(1.6 * 186.9 * 2));
  assert.equal(sizeXlm("large", today), 1700 + Math.ceil(1.6 * 186.9 * 4));
  assert.equal(sizeXlm("creator", today), 100 + Math.ceil(1.6 * 186.9 + 20 * 45.1));
  for (const prices of [BASELINE_PRICES, today]) {
    // The plan printed 0.93 XLM for each unit of the deploy factor: every size that creates holds its creation at that.
    for (const size of sizes.filter((x) => x !== "small")) {
      assert.ok(
        sizeXlm(size, prices) >= SIZE_XLM[size] + 0.93 * (prices.deploy - 1),
        `${size} at ${prices.deploy}`,
      );
    }
    // The parts add up to the plan exactly and each fits one root, whatever the prices.
    const parts = splitPlan(PLAN, PLAN_CEILING, prices);
    for (const size of sizes) {
      assert.equal(
        parts.reduce((n, p) => n + p[size], 0),
        PLAN[size],
      );
    }
    for (const part of parts) assert.ok(planTotal(part, prices) <= PLAN_CEILING);
    assert.ok(planTotal(PLAN, prices) <= parts.length * PLAN_CEILING);
    assert.ok(
      planTotal(PLAN, prices) > (parts.length - 1) * PLAN_CEILING * 0.5,
      "no more roots than needed",
    );
  }
  // Higher prices ask for more XLM, and for more roots.
  assert.ok(planTotal(PLAN, today) > planTotal(PLAN));
  assert.ok(splitPlan(PLAN, PLAN_CEILING, today).length > splitPlan(PLAN).length);
});

test("the header line names the measured prices, the sizes and the totals", () => {
  const line = priceLine({ deploy: 104.5, rent: 40.1 }, planFor(["web", "health"]), 1);
  assert.match(line, /deployment costs 104\.5 times/);
  assert.match(line, /an entry longer 40\.1 times/);
  assert.match(line, /small \d+, creator \d+/);
  assert.match(line, /1 faucet root\./);
});

test("each set's planned accounts are the funded() calls in its script, through the helpers that call it", () => {
  const files: Record<string, string> = {
    mixed: "mixed-signers",
    safe: "safe-treasury",
    wallet: "wallet-signing",
    checkfix: "check-fix",
  };
  for (const [name, planned] of Object.entries(NEEDS)) {
    if (name === "mainnet" || name === "story") continue;
    const source = readFileSync(
      fileURLToPath(new URL(`../../live/${files[name] ?? name}.ts`, import.meta.url)),
      "utf8",
    );
    const { counted, unsettled } = countFunded(source);
    assert.deepEqual(unsettled, [], `${name}: funded() runs in a loop, so its count is not known`);
    assert.deepEqual(counted, planned, `${name}: the plan and the script differ`);
  }
});

test("the counting follows a helper to every place it is called from, and reports a loop", () => {
  const helper = `async function make() {\n  return await funded();\n}\nawait make();\nawait make();\nconst one = await funded("standard");\n`;
  assert.deepEqual(countFunded(helper).counted, {
    small: 2,
    standard: 1,
    medium: 0,
    large: 0,
    creator: 0,
  });
  const looped = `for (const x of xs) {\n  await funded();\n}\n`;
  assert.equal(countFunded(looped).unsettled.length, 1);
  const arrow = `const make = async () => {\n  return funded("small");\n};\nawait make();\nawait Promise.all([make(), make()]);\n`;
  assert.equal(countFunded(arrow).counted.small, 3);
});
