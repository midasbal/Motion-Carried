import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { treasuryEntry } from "./enter.js";

test("a valid smart or classic address opens its treasury page, with the spaces around it ignored", () => {
  const classic = Keypair.random().publicKey();
  const smart = StrKey.encodeContract(Buffer.alloc(32, 7));
  assert.deepEqual(treasuryEntry(classic), { path: `/treasury/${classic}` });
  assert.deepEqual(treasuryEntry(`  ${smart}\n`), { path: `/treasury/${smart}` });
});

test("anything else is refused in one sentence: an empty box, a secret key, a muxed address, a changed character, a hash", () => {
  const classic = Keypair.random().publicKey();
  const changed = `${classic.slice(0, 55)}${classic.endsWith("A") ? "B" : "A"}`;
  const muxed = StrKey.encodeMed25519PublicKey(Buffer.alloc(40, 1));
  for (const text of [
    "",
    "   ",
    Keypair.random().secret(),
    muxed,
    changed,
    "ab".repeat(32),
    "hello",
  ]) {
    const entry = treasuryEntry(text);
    assert.ok("problem" in entry, `${text.slice(0, 12)} is refused`);
    assert.equal(entry.problem.split(/(?<=[.!?])\s/).length, 1, "one sentence");
    assert.ok(
      !entry.problem.includes(text.trim()) || text.trim() === "",
      "the refusal does not echo what was typed",
    );
  }
});
