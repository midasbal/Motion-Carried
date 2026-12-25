import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CHECKER_FILE_ROW,
  goOnWithout,
  INDEPENDENT_SCOPE,
  independentText,
  NOT_RUN_BLOCK,
  runIndependent,
} from "./independent.js";
import { checkerBytes, recordedChecker, testChecker } from "./test-checker.js";
import { classicTreasury } from "./test-support.js";

const { proposal } = classicTreasury();

test("the shipped file is hashed against the record, runs, and agrees on a proposal", async () => {
  const result = await runIndependent(testChecker(), proposal);
  assert.equal(result.report.available, true);
  assert.equal(result.report.failed, 0);
  assert.equal(result.blocked, undefined);
  // A classic payout: the transaction hash, and what it pays.
  assert.equal(result.report.checks.length, 2);
  assert.match(
    result.text,
    new RegExp(
      `^Independent check in this browser \\(a second implementation written in Rust, compiled to WebAssembly, loaded from this site, sha256 ${recordedChecker.sha256.slice(0, 12)}\\): 2 of 2 comparisons agree\\.`,
    ),
  );
  assert.match(result.scope, /guards against a fault in one of the two implementations/);
  assert.match(result.scope, /does not guard against this site serving a changed page/);
});

test("the file is read once and its instance kept", async () => {
  let reads = 0;
  const check = testChecker(async () => {
    reads += 1;
    return checkerBytes();
  });
  await check.check(proposal);
  await check.check(proposal);
  assert.equal(reads, 1);
});

test("one changed byte is a failed check on the file, and nothing is compiled from it", async () => {
  const changed = checkerBytes();
  const at = Math.floor(changed.length / 2);
  changed[at] = (changed[at] ?? 0) ^ 1;
  const result = await runIndependent(
    testChecker(async () => changed),
    proposal,
  );
  assert.equal(result.report.available, true);
  assert.equal(result.report.failed, 1);
  assert.equal(result.report.checks.length, 1);
  assert.equal(result.report.checks[0]?.what, CHECKER_FILE_ROW);
  assert.match(
    result.report.checks[0]?.detail ?? "",
    new RegExp(`records sha256 ${recordedChecker.sha256}, the file served is [0-9a-f]{64}`),
  );
  assert.match(result.text, /FAILED\. The checker file is not the recorded one/);
  assert.match(result.blocked ?? "", /Nothing was signed/);
});

test("a file whose source stamp is not the recorded one is a failed check on the file", async () => {
  const stamp = "ab".repeat(32);
  const result = await runIndependent(
    testChecker(async () => checkerBytes(), { ...recordedChecker, sourceStamp: stamp }),
    proposal,
  );
  assert.equal(result.report.failed, 1);
  assert.equal(result.report.checks[0]?.what, CHECKER_FILE_ROW);
  assert.match(
    result.report.checks[0]?.detail ?? "",
    new RegExp(`records the source stamp ${stamp}`),
  );
});

test("a file that cannot be had is a check that did not run, and blocks signing until the box is ticked", async () => {
  const gone = await runIndependent(
    testChecker(async () => {
      throw new Error("the site answered 404");
    }),
    proposal,
  );
  assert.equal(gone.report.available, false);
  assert.match(gone.report.reason ?? "", /could not be fetched \(the site answered 404\)/);
  assert.equal(gone.blocked, NOT_RUN_BLOCK);
  assert.equal(gone.overridable, true);
  assert.match(
    gone.text,
    /NOT RUN.*blocked here until you tick "Approve without the second check"/,
  );
  const onward = goOnWithout(gone);
  assert.equal(onward.blocked, undefined);
  assert.equal(onward.skipped, true);
  // An error page served in place of the file is a missing file, not a changed one.
  const page = await runIndependent(
    testChecker(async () => new TextEncoder().encode("<!doctype html><title>x</title>")),
    proposal,
  );
  assert.equal(page.report.available, false);
  assert.equal(page.report.failed, 0);
  // A file that never arrives gives up after the time given.
  const slow = await runIndependent(
    testChecker(() => new Promise(() => {}), recordedChecker, 0.05),
    proposal,
  );
  assert.equal(slow.report.available, false);
  assert.match(slow.report.reason ?? "", /not ready within 0.05 seconds/);
});

test("a browser without WebAssembly reports that the check did not run", async () => {
  const kept = Object.getOwnPropertyDescriptor(globalThis, "WebAssembly");
  Object.defineProperty(globalThis, "WebAssembly", { value: undefined, configurable: true });
  try {
    const result = await runIndependent(testChecker(), proposal);
    assert.equal(result.report.available, false);
    assert.equal(result.report.reason, "this browser has no WebAssembly");
    assert.equal(result.blocked, NOT_RUN_BLOCK);
  } finally {
    if (kept) Object.defineProperty(globalThis, "WebAssembly", kept);
  }
});

test("an app started without the checker file says the check did not run", async () => {
  const result = await runIndependent(undefined, proposal);
  assert.equal(result.report.available, false);
  assert.equal(result.blocked, NOT_RUN_BLOCK);
});

test("a check that ran and disagreed stays blocked even when the box is ticked", async () => {
  const stamp = "ab".repeat(32);
  const result = await runIndependent(
    testChecker(async () => checkerBytes(), { ...recordedChecker, sourceStamp: stamp }),
    proposal,
  );
  assert.ok(result.blocked !== undefined);
  assert.equal(result.overridable, false);
  assert.equal(goOnWithout(result).blocked, result.blocked);
  assert.equal(goOnWithout(result).skipped, false);
});

test("a disagreement is worded with its rows and blocks, and the scope names what it does not cover", () => {
  const text = independentText(
    {
      available: true,
      failed: 1,
      checks: [
        { chunk: 0, what: "signature payload", ok: true, detail: "x matches" },
        {
          chunk: 0,
          what: "digest every signer approves",
          ok: false,
          detail: "recorded a, recomputed b",
        },
      ],
    },
    recordedChecker,
    "abc",
  );
  assert.match(
    text,
    /1 of 2 comparisons DISAGREE\. Do not approve this proposal\. chunk 1 digest every signer approves: recorded a, recomputed b\./,
  );
  assert.match(INDEPENDENT_SCOPE, /carried verify --full/);
  assert.match(INDEPENDENT_SCOPE, /npm run digest:wasm -- --check/);
});
