import assert from "node:assert/strict";
import { test } from "node:test";
import {
  beginSet,
  countStatuses,
  exitCode,
  record,
  recordSetup,
  retireId,
  setupResults,
  summaryLine,
} from "./claims.js";

test("each status is counted apart and only FAIL (or a broken setup) fails the run", () => {
  const set = "unit";
  const rows = [
    record(set, "a claim that held", "PASS", "ledger 10", 5),
    record(set, "a claim that did not", "FAIL", "boom", 5),
    record(set, "an experiment", "OBSERVED", "RESULT accepted", 5),
    record(set, "a check without its tool", "SKIP", "no cargo here", 5),
    record(set, "another claim that held", "PASS", "ledger 11", 5),
  ];
  const c = countStatuses(rows);
  assert.deepEqual(c, {
    total: 5,
    passed: 2,
    failed: 1,
    observed: 1,
    skipped: 1,
    blocked: 0,
  });
  assert.equal(summaryLine(c), "5 claims: 2 passed, 1 failed, 1 observed, 1 skipped");
  assert.equal(exitCode(c), 1);
  const calm = countStatuses(rows.filter((r) => r.status !== "FAIL"));
  assert.equal(exitCode(calm), 0, "observed and skipped claims do not fail a run");
  assert.equal(exitCode(calm, 1), 1, "a broken setup step fails a run");
  const stuck = [
    ...(calm.total ? rows.filter((r) => r.status !== "FAIL") : []),
    record(set, "a claim that needed a failed one", "SKIP", "needs unit.02, which failed", 0, true),
  ];
  const held = countStatuses(stuck);
  assert.equal(held.blocked, 1);
  assert.equal(held.skipped, 2);
  assert.equal(
    summaryLine(held),
    "5 claims: 2 passed, 0 failed, 1 observed, 2 skipped (1 of them because a claim or step they need did not pass)",
  );
  assert.equal(
    exitCode(held),
    1,
    "a claim left unrun because one it needs did not pass fails a run",
  );
});

test("a setup step is not a claim but keeps the numbering of the claims after it", () => {
  const before = record("numbering", "first", "PASS", "", 0);
  const s = recordSetup("numbering", "fund the account", true, "ok");
  const after = record("numbering", "second", "PASS", "", 0);
  assert.equal(before.id, "numbering.01");
  assert.equal(after.id, "numbering.03");
  assert.ok(setupResults().includes(s));
});

test("a retired id is burned, so the next claim of the set does not take it", () => {
  beginSet("retired-unit");
  const first = record("retired-unit", "one", "PASS", "ledger 1", 1);
  retireId();
  const next = record("retired-unit", "two", "PASS", "ledger 2", 1);
  assert.deepEqual([first.id, next.id], ["retired-unit.01", "retired-unit.03"]);
});
