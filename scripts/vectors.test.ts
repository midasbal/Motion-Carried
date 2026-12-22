import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { expectedAnswers, type Vector, vectorRequests } from "@motion-carried/core/vectors";
import { agrees, isSkip, type LineChecker, nativeChecker, wasmChecker } from "./checkers.js";
import { repoPath } from "./live/repo.js";
import { VECTOR_FILE, vectorsFileText } from "./vectors-file.js";

/**
 * The published vectors (contracts/digest-check/vectors.json): the file is what its seed gives,
 * and the WebAssembly build and the native program (when it is built) answer every vector as
 * published. The TypeScript library and the Rust crate run the same file in their own tests.
 */
const text = readFileSync(repoPath(...VECTOR_FILE), "utf8");
const file = JSON.parse(text) as { counts: { total: number }; vectors: Vector[] };

test("the published vector file is exactly what its seed generates", () => {
  assert.equal(text, vectorsFileText(), "run npm run vectors and commit the result");
});

function runVectors(checker: LineChecker): number {
  const requests = file.vectors.flatMap((v) => vectorRequests(v).map((r) => r.line));
  const answers = checker.ask(requests);
  assert.equal(answers.length, requests.length);
  let at = 0;
  for (const v of file.vectors) {
    const want = expectedAnswers(v);
    want.forEach((w, i) => {
      assert.ok(
        agrees(w, answers[at + i]),
        `${checker.name}: ${v.id} (${v.tags.join(", ")}) request ${i + 1}: wanted ${w.slice(0, 200)}, got ${(answers[at + i] ?? "").slice(0, 200)}`,
      );
    });
    at += want.length;
  }
  assert.equal(at, answers.length);
  return file.vectors.length;
}

test("the WebAssembly build answers every published vector as published", async (t) => {
  const wasm = await wasmChecker();
  if (isSkip(wasm)) return t.skip(wasm.skip);
  const ran = runVectors(wasm);
  assert.equal(ran, file.counts.total);
  console.log(`vectors.json: WebAssembly ran ${ran} vectors`);
});

test("the native program answers every published vector as published", (t) => {
  const native = nativeChecker();
  if (isSkip(native)) return t.skip(native.skip);
  const ran = runVectors(native);
  assert.equal(ran, file.counts.total);
  console.log(`vectors.json: native Rust ran ${ran} vectors`);
});
