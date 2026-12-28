import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { isSmartChunk, type Proposal } from "../proposals/model.js";
import { inspectProposal } from "../proposals/view.js";
import { describeProposal } from "./decode.js";

// The executed standing order proposal of the reference treasury, exactly as the pool stored it.
const stored = JSON.parse(
  readFileSync(new URL("../../test-data/reference-order-proposal.json", import.meta.url), "utf8"),
) as Proposal;

test("an executed standing order proposal is read as the order, with no unknown policy warning", () => {
  const view = inspectProposal(stored);
  const chunk = view.chunks[0];
  assert.ok(chunk && "warnings" in chunk.decode, "the chunk is decoded");
  const warnings = chunk.decode.warnings;
  assert.equal(
    warnings.some((w) => w.code === "unknown-policy"),
    false,
    JSON.stringify(warnings),
  );
  const words = chunk.decode.lines.map((l) => l.text).join("\n");
  assert.match(words, /standing order/i);
  assert.doesNotMatch(words, /unknown policy/);
});

test("the pinned address is only a fallback: a code hash read from the network decides", () => {
  const signable = stored.chunks[0]?.signable;
  assert.ok(signable && isSmartChunk(signable));
  const policy = "CD52FNCPNXNVLVORXSEAFEKERU2UPPUPCH5SFGXJAUVR2OQSAOZBZ2VM";
  const other = describeProposal(signable, undefined, {
    wasmHashes: { [policy]: "ab".repeat(32) },
  });
  assert.equal(
    other.warnings.some((w) => w.code === "unknown-policy"),
    true,
    "code that is not the pinned build is not read as the order",
  );
});
