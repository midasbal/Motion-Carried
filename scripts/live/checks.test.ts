import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decodeEvidence,
  isTransient,
  judgeRefusal,
  shownDecode,
  THRESHOLD_REFUSED,
  withRetry,
} from "./checks.js";

test("a dropped request or a timeout is never a refusal, even when the pattern is loose", () => {
  const loose = /failed|authorization|timeout/i;
  for (const text of [
    "fetch failed",
    "TypeError: fetch failed",
    "connect ETIMEDOUT 34.1.2.3:443",
    "network timeout at: https://soroban-testnet.stellar.org",
    "request timed out",
    "The operation was aborted due to timeout",
    "read ECONNRESET",
  ]) {
    const v = judgeRefusal(new Error(text), loose);
    assert.equal(v.kind, "network", text);
  }
});

test("the product's own text is a refusal; another product error is 'other'", () => {
  const v = judgeRefusal(
    new Error("Not enough signers approved. The threshold of the rule is not met."),
    THRESHOLD_REFUSED,
  );
  assert.equal(v.kind, "refused");
  const other = judgeRefusal(new Error("The account does not exist."), THRESHOLD_REFUSED);
  assert.equal(other.kind, "other");
  const detail = Object.assign(new Error("It was refused."), { detail: "Error(Contract, #3202)" });
  assert.equal(judgeRefusal(detail, THRESHOLD_REFUSED).kind, "refused");
});

test("the transient pattern names tokens; a bare status number or the word failed does not match", () => {
  assert.equal(isTransient("Authorization failed. A required signature is missing."), false);
  assert.equal(isTransient("transaction abc failed"), false);
  assert.equal(isTransient("ledger 5030 and balance 5040"), false);
  assert.equal(isTransient("fetch failed"), true);
});

test("a transient failure is retried once; a real error is thrown at once", async () => {
  let calls = 0;
  const out = await withRetry(
    async () => {
      calls++;
      if (calls === 1) throw new Error("fetch failed");
      return "ok";
    },
    { delayMs: 1 },
  );
  assert.equal(out, "ok");
  assert.equal(calls, 2);

  let real = 0;
  await assert.rejects(
    withRetry(async () => {
      real++;
      throw new Error("Not enough signers approved");
    }),
    /Not enough signers/,
  );
  assert.equal(real, 1);

  let always = 0;
  await assert.rejects(
    withRetry(
      async () => {
        always++;
        throw new Error("fetch failed");
      },
      { delayMs: 1 },
    ),
    /fetch failed/,
  );
  assert.equal(always, 2);
});

const SCREEN = [
  "-".repeat(72),
  "Proposal 0123",
  "  treasury   CA",
  "Chunk 1 of 2   state pending",
  "  Send 2 XLM to GAAA",
  "  Fingerprint to compare on another device: abcd",
  "",
  "Chunk 2 of 2   state pending",
  "  Send 3 XLM to GBBB",
  "Approvals (1):",
  "  GCCC  2 chunk(s)",
  "Checked against the chain now: not ready.",
  "-".repeat(72),
].join("\n");

test("what a party was shown is read from its screen, whole lines, and never empty", () => {
  const shown = shownDecode(SCREEN);
  assert.deepEqual(shown.slice(0, 2), ["Chunk 1 of 2   state pending", "  Send 2 XLM to GAAA"]);
  assert.ok(!shown.some((l) => /Approvals|GCCC/.test(l)));
  const text = decodeEvidence(shown);
  assert.match(text, /Send 2 XLM to GAAA/);
  assert.match(text, /Send 3 XLM to GBBB/);
  assert.doesNotMatch(text, /Fingerprint/);
});

test("an empty decode is a failure, and a long one says how much it left out", () => {
  assert.throws(() => decodeEvidence([]), /decode is empty/);
  assert.throws(() => decodeEvidence(["", "   ", "-".repeat(20)]), /decode is empty/);
  assert.throws(() => decodeEvidence(shownDecode("no screen was printed here")), /empty/);
  const long = Array.from({ length: 15 }, (_, i) => `line ${i}`);
  assert.match(decodeEvidence(long, 12), /\(3 more lines not repeated here\)$/);
  assert.equal(decodeEvidence(["a", "b"]), "a | b");
});
