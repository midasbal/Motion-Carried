import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createNavigationHolds, settleBack } from "./nav-holds.js";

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

test("the browser's Back while a step is running asks, and a no puts the address back", () => {
  const holds = createNavigationHolds();
  const restored: string[] = [];
  const restore = (p: string): void => {
    restored.push(p);
  };
  assert.equal(
    settleBack(holds, () => false, "/treasury/C1", restore),
    true,
    "nothing held: the move stands and nobody is asked",
  );
  const letGo = holds.hold("A payment is being sent.");
  assert.equal(
    settleBack(holds, () => false, "/treasury/C1", restore),
    false,
  );
  assert.deepEqual(restored, ["/treasury/C1"]);
  assert.equal(
    settleBack(holds, () => true, "/treasury/C1", restore),
    true,
    "yes leaves anyway",
  );
  assert.equal(restored.length, 1, "nothing is restored when the person agrees to leave");
  letGo();
  assert.equal(
    settleBack(holds, () => false, "/treasury/C1", restore),
    true,
  );
});

test("every page that sends something from the browser holds navigation while it is running", () => {
  const page = (name: string): string =>
    readFileSync(new URL(`../../src/pages/${name}.tsx`, import.meta.url), "utf8");
  const guarded: [string, number][] = [
    ["execute", 1],
    ["rent", 1],
    ["treasury", 2],
  ];
  for (const [name, times] of guarded) {
    const calls = page(name).match(/useLeaveGuard\(/g)?.length ?? 0;
    assert.equal(calls, times, `${name} holds navigation ${times} time(s)`);
  }
  const router = readFileSync(new URL("../../src/router.tsx", import.meta.url), "utf8");
  assert.match(router, /beforeunload/, "closing the tab asks too");
  assert.match(router, /settleBack\(/, "the Back button is held too");
});

test("the execute section starts one send at a time, and the send does not belong to the section: leaving the page after a yes does not stop it or start another", () => {
  const page = readFileSync(new URL("../../src/pages/execute.tsx", import.meta.url), "utf8");
  // A second press that lands before the page has redrawn is turned away at the top of the one function every send goes through.
  const attempt =
    /async function attempt\([^)]*\)[^{]*\{([\s\S]*?)\n {2}\}\n/.exec(page)?.[1] ?? "";
  assert.match(attempt, /if \(sending\.current\) return;\s*sending\.current = true;/);
  assert.match(
    attempt,
    /finally \{\s*sending\.current = false;/,
    "the guard is let go on every ending",
  );
  for (const send of ["wallet", "pageKey", "send"]) {
    assert.match(
      page,
      new RegExp(`const ${send} = [^\\n]*\\n?\\s*attempt\\(`),
      `${send} goes through the guarded function`,
    );
  }
  // What sends is a function of the data layer, called with the app and the proposal id: nothing in it reads the page's lifetime.
  const data = readFileSync(new URL("../../src/data/execute.ts", import.meta.url), "utf8");
  assert.doesNotMatch(
    data,
    /AbortSignal|signal\.aborted|\.aborted/,
    "a send never stops because a page was left",
  );
});
