import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  assembleProposal,
  type IndependentReport,
  type Proposal,
  summarizeContexts,
  TESTNET,
  TESTNET_CONTRACTS,
} from "@motion-carried/core";
import { xdr } from "@stellar/stellar-sdk";
import {
  CHECKER_FILE_ROW,
  goOnWithout,
  INDEPENDENT_SCOPE,
  independentText,
  NOT_RUN_BLOCK,
  runIndependent,
  withCoverage,
} from "./independent.js";
import { checkerBytes, recordedChecker, testChecker } from "./test-checker.js";
import { classicTreasury } from "./test-support.js";

const { proposal } = classicTreasury();

test("the shipped file is hashed against the record, runs, and agrees on a proposal", async () => {
  const result = await runIndependent(testChecker(), proposal);
  assert.equal(result.report.available, true);
  assert.equal(result.report.failed, 0);
  assert.equal(result.blocked, undefined);
  // A classic payout: the transaction hash, what the transaction changes besides payments, and what it pays.
  assert.equal(result.report.checks.length, 3);
  assert.match(
    result.text,
    new RegExp(
      `^Independent check in this browser \\(a second implementation written in Rust, compiled to WebAssembly, loaded from this site, sha256 ${recordedChecker.sha256.slice(0, 12)}\\): 3 of 3 comparisons agree\\.`,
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
  assert.match(INDEPENDENT_SCOPE, /npm run digest:wasm -- --check/);
  // `carried verify --full` only prints complete addresses and hashes: it is no protection against a changed site.
  assert.doesNotMatch(INDEPENDENT_SCOPE, /verify --full/);
});

/** A smart proposal over the entry of a published vector, with the hashes of that entry, as the product assembles one. */
function proposalOfVector(tag: string): Proposal {
  const file = JSON.parse(
    readFileSync(
      new URL("../../../../../contracts/digest-check/vectors.json", import.meta.url),
      "utf8",
    ),
  ) as {
    vectors: {
      tags: string[];
      input: { accountEntry: string; ruleIds: number[] };
      expected: { account: string };
    }[];
  };
  const v = file.vectors.find((x) => x.tags.includes(tag));
  assert.ok(v, tag);
  const entry = xdr.SorobanAuthorizationEntry.fromXDR(v.input.accountEntry, "base64");
  const root = summarizeContexts(entry)[0];
  assert.ok(root);
  const signable = assembleProposal({
    network: TESTNET,
    account: v.expected.account,
    wasmHash: TESTNET_CONTRACTS.accountWasmHash,
    call: { contract: root.contract, function: root.function, args: root.args },
    entry,
    ruleIds: v.input.ruleIds,
  });
  return { id: tag, chunks: [{ index: 0, signable, state: "pending" }] } as unknown as Proposal;
}

test("a governance change the checker reads and agrees on lets approval go on, with no box", async () => {
  const p = proposalOfVector("set-threshold");
  const result = withCoverage(await runIndependent(testChecker(), p), p);
  assert.equal(result.report.failed, 0);
  assert.equal(result.report.unread, undefined);
  assert.equal(result.blocked, undefined);
  assert.equal(result.overridable, false);
  assert.match(result.text, /comparisons agree\.$/);
  assert.doesNotMatch(
    result.text,
    /recomputed/,
    "what was recomputed is said once, in the coverage line",
  );
  assert.match(result.coverage[0] ?? "", /it recomputed and compared .*changes to the treasury/);
  assert.doesNotMatch(result.coverage[0] ?? "", /no governance change was found/);
});

test("a call the checker does not read blocks, names the part, and may be gone past with the box", async () => {
  for (const tag of ["unknown-function-on-account", "unknown-policy-contract-in-new-rule"]) {
    const p = proposalOfVector(tag);
    const result = withCoverage(await runIndependent(testChecker(), p), p);
    assert.equal(result.report.available, true, tag);
    assert.equal(result.report.failed, 0, tag);
    assert.equal(result.report.unread, 1, tag);
    assert.match(result.blocked ?? "", /did not read one part/, tag);
    assert.match(result.blocked ?? "", /Tick "Approve without the second check"/, tag);
    assert.equal(result.overridable, true, tag);
    assert.match(result.text, /could not be made because the checker did not read that part/, tag);
    assert.match(
      result.coverage[0] ?? "",
      /it did not read changes to the treasury .*not read by the checker/,
      tag,
    );
    const onward = goOnWithout(result);
    assert.equal(onward.blocked, undefined, tag);
    assert.equal(onward.skipped, true, tag);
  }
});

test("a disagreement is never overridable, even when another part was not read", () => {
  const report: IndependentReport = {
    available: true,
    failed: 1,
    unread: 1,
    checks: [
      { chunk: 0, what: "changes to the treasury", ok: false, detail: "change 1: x" },
      { chunk: 0, what: "changes to the treasury", ok: false, unread: true, detail: "not read" },
    ],
  };
  const checker = { record: recordedChecker, check: async () => report };
  return runIndependent(checker, proposal).then((result) => {
    assert.match(result.blocked ?? "", /disagrees/);
    assert.equal(result.overridable, false);
    assert.equal(goOnWithout(result).blocked, result.blocked);
    assert.equal(goOnWithout(result).skipped, false);
  });
});
