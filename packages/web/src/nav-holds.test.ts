import assert from "node:assert/strict";
import { test } from "node:test";
import { createNavigationHolds } from "./nav-holds.js";

test("a page that holds navigation makes a move ask first, and letting go ends the question", () => {
  const holds = createNavigationHolds();
  const asked: string[] = [];
  const no = (m: string): boolean => {
    asked.push(m);
    return false;
  };
  assert.equal(holds.mayLeave(no), true, "nothing held: no question");
  assert.deepEqual(asked, []);
  const let_go = holds.hold("A creation is running.");
  assert.equal(holds.mayLeave(no), false, "the answer no keeps the person on the page");
  assert.deepEqual(asked, ["A creation is running."]);
  assert.equal(
    holds.mayLeave(() => true),
    true,
    "the answer yes leaves anyway",
  );
  let_go();
  assert.equal(holds.mayLeave(no), true);
  assert.equal(asked.length, 1, "no second question once nothing is held");
});
