import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { requireMatchingDigest } from "./create.js";

test("a digest the treasury does not compute the same way is refused with both prefixes", () => {
  requireMatchingDigest({ local: "aa".repeat(32), onChain: "aa".repeat(32), matches: true });
  assert.throws(
    () =>
      requireMatchingDigest({ local: "aa".repeat(32), onChain: "bb".repeat(32), matches: false }),
    /computes a different digest \(bbbbbbbbbbbbbbbb\) than this library \(aaaaaaaaaaaaaaaa\)/,
  );
});

test("the drafter asks the account for its own digest, and checks it, before a chunk is kept", () => {
  // The drafter needs a node to run; what must never go missing is the order of its steps, so the
  // compiled drafter is read for them: ask the treasury, require the match, and only then keep the chunk.
  const source = readFileSync(new URL("./create.js", import.meta.url), "utf8");
  const body = source.slice(source.indexOf("async function createSmartProposalChecked"));
  const asked = body.indexOf("crossCheckDigest(");
  const required = body.indexOf("requireMatchingDigest(");
  const kept = body.indexOf("chunks.push(");
  assert.ok(asked > 0, "the account's own digest is asked for");
  assert.ok(required > asked, "the answer is checked");
  assert.ok(kept > required, "the chunk is kept only after the check");
});
