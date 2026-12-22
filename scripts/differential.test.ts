import assert from "node:assert/strict";
import { test } from "node:test";
import {
  expectedAnswers,
  referenceAnswer,
  type Vector,
  vectorRequests,
} from "@motion-carried/core/vectors";
import { agrees, isSkip, type LineChecker, nativeChecker, wasmChecker } from "./checkers.js";
import { differentialCases } from "./vector-gen.js";

/**
 * The differential test: thousands of generated proposals, from a seed, are given to the
 * TypeScript library, the WebAssembly build and the native program; every digest and every list
 * of payments must be the same. The native program answers all its lines in one process.
 */
const PROPOSALS = 1300;
const DIGESTS = 500;
const SEED = "motion-carried-differential-1";

const started = Date.now();
const cases = differentialCases(SEED, PROPOSALS, DIGESTS).map((c, i): Vector => {
  const expected = referenceAnswer(c.kind, c.input);
  return { id: `case-${i}`, kind: c.kind, tags: c.tags, input: c.input, expected };
});
const requests = cases.flatMap((v) => vectorRequests(v).map((r) => ({ v, line: r.line })));
const want = cases.flatMap((v) => expectedAnswers(v));
console.log(
  `differential: ${cases.length} cases (${PROPOSALS} proposals and ${DIGESTS} digests), ${requests.length} request lines, prepared in ${Date.now() - started} ms`,
);

function compare(checker: LineChecker): void {
  const t0 = Date.now();
  const answers = checker.ask(requests.map((r) => r.line));
  assert.equal(answers.length, requests.length);
  const bad: string[] = [];
  answers.forEach((a, i) => {
    if (!agrees(want[i] as string, a)) {
      bad.push(
        `${(requests[i] as { v: Vector }).v.tags.join(",")}: ${(requests[i] as { line: string }).line.slice(0, 80)}... wanted ${(want[i] as string).slice(0, 160)} got ${a?.slice(0, 160)}`,
      );
    }
  });
  console.log(
    `differential: ${checker.name} answered ${answers.length} lines in ${Date.now() - t0} ms, ${bad.length} differ`,
  );
  assert.deepEqual(bad.slice(0, 5), [], `${bad.length} answers differ from the TypeScript library`);
}

test("the generated proposals are of every kind and size the generator promises", () => {
  assert.ok(cases.length >= 2000, `${cases.length} cases`);
  const tags = new Set(cases.flatMap((c) => c.tags));
  for (const t of [
    "several-chunks",
    "payee-muxed-id-max",
    "batch-differs",
    "memo-hash",
    "asset-credit12",
  ]) {
    assert.ok(tags.has(t), t);
  }
});

test("the WebAssembly build agrees with the TypeScript library on every generated proposal", async (t) => {
  const wasm = await wasmChecker();
  if (isSkip(wasm)) return t.skip(wasm.skip);
  compare(wasm);
});

test("the native program agrees with the TypeScript library on every generated proposal", (t) => {
  const native = nativeChecker();
  if (isSkip(native)) return t.skip(native.skip);
  compare(native);
});
