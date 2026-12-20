import assert from "node:assert/strict";
import { test } from "node:test";
import type { EntryHealth } from "@motion-carried/core";
import { type Probe, sharedProblem, unreachableProblem } from "./preflight.js";

const answers = (what: string): Probe => ({ what, run: async () => "ok" });
const silent = (what: string, why: string): Probe => ({
  what,
  run: async () => {
    throw new Error(why);
  },
});

test("when everything answers there is nothing to say", async () => {
  assert.equal(await unreachableProblem([answers("the faucet"), answers("Horizon")]), undefined);
});

test("the first thing that does not answer is named in one sentence with the likely cause", async () => {
  const text = await unreachableProblem([
    answers("the faucet"),
    silent("Horizon", "fetch failed"),
    silent("the Soroban RPC", "timeout"),
  ]);
  assert.match(
    text ?? "",
    /^The test network cannot be reached from this machine: Horizon did not answer \(fetch failed\)\./,
  );
  assert.match(text ?? "", /HTTP_PROXY/);
  assert.doesNotMatch(text ?? "", /Soroban RPC/);
});

const entry = (label: string, state: EntryHealth["state"]): EntryHealth => ({
  label,
  kind: "contract-instance",
  role: "policy",
  keyXdr: label,
  state,
});

test("shared contracts that are live are fine, expiring ones too", () => {
  assert.equal(sharedProblem([entry("a", "live"), entry("b", "expiring")]), undefined);
});

test("a shared contract the network no longer holds says it was probably reset and what needs updating", () => {
  const text = sharedProblem([entry("threshold policy (instance)", "missing"), entry("b", "live")]);
  assert.match(text ?? "", /no longer holds threshold policy \(instance\): it was probably reset/);
  assert.match(text ?? "", /pinned in the product need updating/);
});

test("an archived shared contract says it can be restored by anyone", () => {
  const text = sharedProblem([entry("spending limit policy (code)", "archived")]);
  assert.match(
    text ?? "",
    /spending limit policy \(code\) on the test network is archived; anyone can restore them/,
  );
});
