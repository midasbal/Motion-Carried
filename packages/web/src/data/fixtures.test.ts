import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";

// The captured answers the page rounds test against: each one parses, the index names each one,
// and none carries a secret key or a read token.
const root = new URL("../../../../web/src/fixtures/", import.meta.url);
const files = readdirSync(root, { recursive: true, encoding: "utf8" })
  .filter((f) => f.endsWith(".json"))
  .map((f) => f.split("\\").join("/"))
  .sort();

test("every fixture parses and the index names each one with its source", () => {
  assert.ok(files.length > 20);
  const index = JSON.parse(readFileSync(new URL("index.json", root), "utf8")) as {
    files: Record<string, { source: string; derived: boolean; note: string }>;
  };
  const listed = Object.keys(index.files).sort();
  assert.deepEqual(
    listed,
    files.filter((f) => f !== "index.json"),
  );
  for (const f of files) {
    JSON.parse(readFileSync(new URL(f, root), "utf8"));
    if (f === "index.json") continue;
    const entry = index.files[f];
    assert.ok(entry && entry.source.length > 0 && entry.note.length > 0, f);
    assert.equal(typeof entry.derived, "boolean", f);
  }
});

test("no fixture holds a secret key or a read token", () => {
  for (const f of files) {
    const text = readFileSync(new URL(f, root), "utf8");
    assert.doesNotMatch(text, /mc[rf]_[0-9a-f]{16}_[0-9a-f]{64}/, `${f} holds a read token`);
    assert.doesNotMatch(text, /Bearer /i, `${f} holds an authorization header`);
    for (const seed of text.match(/S[A-Z2-7]{55}/g) ?? [])
      assert.ok(!StrKey.isValidEd25519SecretSeed(seed), `${f} holds a secret key`);
  }
});
