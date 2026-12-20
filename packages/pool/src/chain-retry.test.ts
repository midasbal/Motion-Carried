import assert from "node:assert/strict";
import { test } from "node:test";
import { retried } from "./chain.js";

const failing = (errors: unknown[], value = "ok") => {
  let calls = 0;
  return {
    calls: () => calls,
    fn: async () => {
      const e = errors[calls];
      calls += 1;
      if (e !== undefined) throw e;
      return value;
    },
  };
};

test("a read the network dropped is tried once more, by the same rules the rest of the product uses", async () => {
  for (const text of [
    "fetch failed",
    "The RPC answered 503",
    "Horizon answered 429 for /accounts/G",
    "socket hang up",
  ]) {
    const t = failing([new Error(text)]);
    assert.equal(await retried(t.fn), "ok", text);
    assert.equal(t.calls(), 2, `${text} was retried once`);
  }
});

test("a read that failed for a reason that will not change is not repeated", async () => {
  for (const text of [
    "Horizon answered 400 for /accounts/G",
    "Contract error 10",
    "not a wasm contract",
  ]) {
    const t = failing([new Error(text)]);
    await assert.rejects(retried(t.fn), new RegExp(text.slice(0, 8)));
    assert.equal(t.calls(), 1, `${text} was not retried`);
  }
  const twice = failing([new Error("fetch failed"), new Error("fetch failed")]);
  await assert.rejects(retried(twice.fn), /fetch failed/);
  assert.equal(twice.calls(), 2, "one more try, not a loop");
});
