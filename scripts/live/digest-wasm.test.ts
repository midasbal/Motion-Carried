import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  loadWasm,
  readRecord,
  rebuildSkip,
  sha256,
  sourceStampOf,
  wasmFile,
} from "./digest-wasm.js";

const recorded = readRecord();
const here = { rustc: recorded.builtWith.rustc, targetInstalled: true };

test("the shipped checker file is the recorded one and answers the recorded source stamp", async () => {
  const bytes = readFileSync(wasmFile);
  assert.equal(sha256(bytes), recorded.sha256);
  assert.equal(sourceStampOf(), recorded.sourceStamp);
  const { imports, ask } = await loadWasm(bytes);
  assert.deepEqual(imports, []);
  assert.equal(ask("version"), recorded.sourceStamp);
  assert.match(ask("nonsense"), /^error: /);
});

test("a rebuild is compared only with the compiler and target that made the file", () => {
  assert.equal(rebuildSkip(recorded, here), undefined);
  assert.match(String(rebuildSkip(recorded, { ...here, rustc: "1.0.0" })), /another compiler/);
  assert.match(String(rebuildSkip(recorded, { targetInstalled: true })), /no Rust/);
  assert.match(
    String(rebuildSkip(recorded, { ...here, targetInstalled: false })),
    /rustup target add/,
  );
});
