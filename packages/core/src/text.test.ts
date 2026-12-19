import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import {
  containsSecretSeed,
  hasControls,
  looksLikeSecretSeed,
  plain,
  replaceControls,
} from "./text.js";

const BAD = [
  "\u0000",
  "\u0007",
  "\u001b",
  "\u007f",
  "\u0085",
  "\u009b",
  "\u061c",
  "\u200e",
  "\u200f",
  "\u2028",
  "\u2029",
  "\u202a",
  "\u202e",
  "\u2066",
  "\u2069",
];

test("plain turns every control, separator and direction mark into a visible escape", () => {
  for (const ch of BAD) {
    const out = plain(`a${ch}b`);
    assert.ok(!hasControls(out), `U+${ch.codePointAt(0)?.toString(16)} is gone`);
    assert.match(out, /^a\\u\{[0-9a-f]+\}b$/);
  }
  assert.equal(plain("\u001b[2J\u001b[H fake"), "\\u{1b}[2J\\u{1b}[H fake");
  assert.equal(plain("line one\nline two\ttab\r"), "line one\\u{a}line two\\u{9}tab\\u{d}");
});

test("plain leaves ordinary text alone, in any script, and keeps what the caller says to keep", () => {
  const text = "Zahlung an Müller, 支払い, نص, emoji 👨‍👩‍👧 and a ZWJ";
  assert.equal(plain(text), text);
  assert.equal(plain("a\nb\tc\r", { keep: "\n\t" }), "a\nb\tc\\u{d}");
});

test("with json the escape is the one a JSON parser reads back as the same character", () => {
  const original = "x\u202ey\u2028z";
  const json = `{"v":"${plain(original, { json: true })}"}`;
  assert.deepEqual(JSON.parse(json), { v: original });
});

test("replaceControls takes a fill string or a function, and a keep list", () => {
  assert.equal(replaceControls("a\u001bb", " "), "a b");
  assert.equal(replaceControls("a\nb\u001b", "", "\n"), "a\nb");
  assert.equal(
    replaceControls("\u001b", (c) => String(c)),
    "27",
  );
});

test("a secret seed is recognised anywhere in a text, even glued to other characters", () => {
  const seed = `S${"A".repeat(55)}`;
  assert.ok(looksLikeSecretSeed(seed));
  assert.ok(looksLikeSecretSeed(`X${seed}`), "an uppercase letter glued in front does not hide it");
  assert.ok(looksLikeSecretSeed(`--note=${seed}9`));
  assert.ok(!looksLikeSecretSeed("S".padEnd(20, "A")));
});

test("a real seed is found in a long text, and base64 that only fits the pattern is not mistaken for one", () => {
  const seed = Keypair.random().secret();
  assert.ok(containsSecretSeed(`{"a":"${seed}"}`));
  assert.ok(containsSecretSeed(`X${seed}`), "glued to other characters");
  const lookalike = `S${"AAAAAAAAAAF".padEnd(55, "A")}`;
  assert.ok(looksLikeSecretSeed(lookalike), "the bare pattern flags it");
  assert.ok(!containsSecretSeed(`"txXdr":"${lookalike}"`), "the checksum does not");
});
