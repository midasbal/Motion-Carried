import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeBlock, firstDifference, keyLines, missingKeyLines } from "./decode-compare.js";

const rule = "-".repeat(72);
const id = "ab".repeat(32);
const payee = `G${"A".repeat(55)}`;
const screen = (tail: string[]): string =>
  [
    "Source: pool",
    "Recomputed here from the raw data: the proposal id.",
    rule,
    `Proposal ${id}`,
    "Chunk 1 of 1   state open",
    `  Send 1 XLM to ${payee}.`,
    `    1. 2 XLM to ${payee}`,
    "  warning: first payment to this address",
    "  Fingerprint to compare on another device: 1234-5678",
    ...tail,
    rule,
    "",
  ].join("\n");

test("the decode block starts at the proposal line and drops the independent check", () => {
  const withCheck = screen([
    "",
    "Independent check (second implementation in Rust): NOT RUN.",
    "  more",
  ]);
  const plain = screen([]);
  assert.equal(decodeBlock(withCheck), decodeBlock(plain));
  assert.ok(decodeBlock(plain).startsWith(`Proposal ${id}`));
  assert.ok(decodeBlock(plain).endsWith(rule));
  assert.throws(() => decodeBlock("nothing here"), /no proposal block/);
});

test("the key lines are the addresses, amounts, fingerprints and warnings, and a missing one is named", () => {
  const block = decodeBlock(screen([]));
  const keys = keyLines(block);
  assert.deepEqual(keys.addresses, [payee]);
  assert.deepEqual(keys.amounts, ["1 XLM", "2 XLM"]);
  assert.equal(keys.fingerprints.length, 1);
  assert.deepEqual(keys.warnings, ["warning: first payment to this address"]);
  assert.deepEqual(missingKeyLines(keys, block), []);
  assert.deepEqual(missingKeyLines(keys, block.replaceAll(payee, "GSHORT...")), [
    `addresses: ${payee}`,
  ]);
});

test("the first difference names the line and both texts", () => {
  assert.equal(firstDifference("a\nb", "a\nb"), undefined);
  assert.match(firstDifference("a\nb", "a\nc") ?? "", /line 2: .*"b".*"c"/);
  assert.match(firstDifference("a", "a\nb") ?? "", /line 2: .*\(nothing\)/);
});
