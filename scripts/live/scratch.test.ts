import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { removeAllScratch, scratchDir } from "./scratch.js";

test("a scratch directory holds the program's own state, and is removed when asked", () => {
  const s = scratchDir("unit");
  assert.ok(existsSync(s.dir));
  assert.ok(s.env.CARRIED_STATE_DIR?.startsWith(s.dir));
  assert.ok(s.env.CARRIED_PAYEES_DIR?.startsWith(s.dir));
  writeFileSync(s.path("a.txt"), "x");
  s.remove();
  assert.ok(!existsSync(s.dir));
});

test("each lane of a run gets its own state and payee book", () => {
  const s = scratchDir("lanes");
  const a = s.laneEnv("smart");
  const b = s.laneEnv("classic");
  assert.notEqual(a.CARRIED_STATE_DIR, b.CARRIED_STATE_DIR);
  assert.notEqual(a.CARRIED_PAYEES_DIR, b.CARRIED_PAYEES_DIR);
  assert.ok(a.CARRIED_STATE_DIR?.startsWith(s.dir));
  s.remove();
});

test("every directory still there is removed together", () => {
  const one = scratchDir("one");
  const two = scratchDir("two");
  removeAllScratch();
  assert.ok(!existsSync(one.dir) && !existsSync(two.dir));
});
