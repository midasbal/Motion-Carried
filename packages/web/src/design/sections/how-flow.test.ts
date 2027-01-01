import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CLOSING_BALANCE,
  DIGEST,
  HERO_PROPOSAL,
  HERO_SENTENCE,
  MOVEMENTS,
  OPENING_BALANCE,
  PAYOUT,
  PROVED_THROUGH,
  STEPS,
} from "./facts.js";
import { arrivesAt, FLOW, LAYERS, layers, STEP_COUNT, stepAt, weights } from "./how-flow.js";

test("exactly one step's words are in view at each rest, and none is lost between them", () => {
  for (let i = 0; i < STEP_COUNT; i++) {
    const w = weights((i + 0.5) / STEP_COUNT);
    for (let j = 0; j < STEP_COUNT; j++) {
      assert.ok(Math.abs((w[j] ?? 0) - (i === j ? 1 : 0)) < 1e-9, `step ${j} at rest ${i}`);
    }
  }
  for (let k = 0; k <= 200; k++) {
    for (const v of weights(k / 200)) assert.ok(v >= 0 && v <= 1);
  }
  // The last step's words stay to the end.
  assert.equal(weights(1)[STEP_COUNT - 1], 1);
  assert.equal(stepAt(0).index, 0);
  assert.equal(stepAt(1).index, STEP_COUNT - 1);
});

test("the card is a function of the position alone, and every part is in place by the end", () => {
  assert.deepEqual(layers(0.37), layers(0.37));
  const start = layers(0);
  const end = layers(1);
  for (const name of LAYERS) {
    assert.equal(start[name].on, 0, `${name} is not there at the start`);
    assert.equal(end[name].on, 1, `${name} is there at the end`);
  }
  // The first step shows the proposal alone.
  const first = layers(0.5 / STEP_COUNT);
  for (const name of LAYERS) assert.equal(first[name].on, 0);
});

test("a part arrives once and stays: scrolling forward never takes one away", () => {
  let before = layers(0);
  for (let k = 1; k <= 400; k++) {
    const now = layers(k / 400);
    for (const name of LAYERS) {
      assert.ok(now[name].on >= before[name].on - 1e-12, `${name} on`);
      assert.ok(now[name].age >= before[name].age - 1e-12, `${name} age`);
      assert.ok(now[name].on >= 0 && now[name].on <= 1);
      assert.ok(now[name].age >= 0 && now[name].age <= 1);
    }
    before = now;
  }
  for (const name of LAYERS) assert.ok(arrivesAt(name) <= 1);
});

test("each step adds its own change: the parts arrive in the step the words describe", () => {
  const at = (step: number, local: number): number => (step + local) / STEP_COUNT;
  // Step 2 (index 1): the rebuilt id and digest. Step 3: the two approvals. Step 4: the chain's mark and the balance. Step 5: the books.
  assert.equal(layers(at(0, 0.99)).rebuilt.on, 0);
  assert.equal(layers(at(1, 0.5)).rebuilt.on, 1);
  assert.equal(layers(at(1, 0.99)).approvalA.on, 0);
  assert.equal(layers(at(2, 0.99)).approvalB.on, 1);
  assert.equal(layers(at(2, 0.99)).executed.on, 0);
  assert.equal(layers(at(3, 0.99)).balance.on, 1);
  assert.equal(layers(at(3, 0.99)).books.on, 0);
  assert.equal(layers(at(4, 0.99)).books.on, 1);
  // Earlier parts go quiet once the next step begins, and the newest never is.
  assert.equal(layers(at(1, 0.9)).rebuilt.age, 0);
  assert.equal(layers(at(2, 0.9)).rebuilt.age, 1);
  assert.equal(layers(at(4, 0.99)).books.age, 0);
});

test("every figure the card shows is the recorded one", () => {
  assert.equal(FLOW.sentence, HERO_SENTENCE);
  assert.equal(FLOW.id, HERO_PROPOSAL);
  assert.equal(FLOW.digest, DIGEST);
  assert.equal(FLOW.rule, PAYOUT.rule);
  assert.equal(FLOW.needed, PAYOUT.signatures);
  assert.equal(FLOW.approvals.length, PAYOUT.signatures);
  assert.equal(FLOW.proposedLedger, STEPS[0]?.ledger);
  assert.equal(FLOW.approvals[0]?.ledger, STEPS[1]?.ledger);
  assert.equal(FLOW.approvals[1]?.ledger, STEPS[2]?.ledger);
  assert.equal(FLOW.executedLedger, STEPS[3]?.ledger);
  assert.equal(FLOW.books.throughLedger, STEPS[4]?.ledger);
  assert.equal(FLOW.books.throughLedger, PROVED_THROUGH);
  // The sentence says the amount that left the balance.
  assert.ok(FLOW.sentence.includes(`${FLOW.amount} XLM`));
});

test("the balance steps down by exactly the amount sent, and the books close with a difference of 0", () => {
  const toStroops = (text: string): bigint => {
    const [whole = "0", frac = ""] = text.replace(/,/g, "").split(".");
    return BigInt(whole) * 10_000_000n + BigInt(frac.padEnd(7, "0"));
  };
  assert.equal(
    toStroops(FLOW.balanceBefore) - toStroops(FLOW.amount),
    toStroops(FLOW.balanceAfter),
  );
  assert.equal(FLOW.balanceBefore, "10,000");
  assert.equal(FLOW.balanceAfter, "9,998.7654322");
  assert.equal(FLOW.amount, PAYOUT.amount);
  assert.equal(toStroops(FLOW.books.opening), OPENING_BALANCE);
  assert.equal(toStroops(FLOW.books.net), CLOSING_BALANCE);
  assert.equal(toStroops(FLOW.books.chain), CLOSING_BALANCE);
  assert.equal(FLOW.books.difference, "0");
  assert.equal(FLOW.books.movements, MOVEMENTS.length);
});
