import assert from "node:assert/strict";
import { test } from "node:test";
import {
  executeWithWallet,
  finishExecutorPaste,
  loadExecute,
  prepareExecutorPaste,
  requireTypedId,
} from "./execute.js";
import { walletTxSigner } from "./signers.js";
import { fakePool, ID, testApp } from "./test-support.js";

test("on the main network nothing is sent and the section says why, before the pool is asked", async () => {
  const pool = fakePool({});
  const app = testApp(pool, undefined, {
    VITE_NETWORK: "mainnet",
    VITE_POOL_URL: "https://pool.test",
  });
  const out = await loadExecute(app, ID);
  assert.equal(out.kind, "unavailable");
  assert.match(out.kind === "unavailable" ? out.why : "", /only reads from mainnet/);
  assert.deepEqual(pool.calls, []);
});

test("the account that pays must be a G address, and an empty paste is refused, before anything is read", async () => {
  const pool = fakePool({});
  const app = testApp(pool);
  await assert.rejects(
    prepareExecutorPaste(app, ID, "not an address", "x"),
    /G address of the account that pays/,
  );
  await assert.rejects(
    executeWithWallet(app, ID, walletTxSigner({} as never, "nope"), "x"),
    /G address of the account that pays/,
  );
  await assert.rejects(
    finishExecutorPaste(app, ID, { kind: "classic" } as never, "  "),
    /Paste the signed transaction first/,
  );
  assert.deepEqual(pool.calls, []);
});

test("execute is confirmed by typing the proposal's short id, nothing else", () => {
  const plan = {
    kind: "type-id",
    token: "abcdef012345",
    reasons: [],
    warnings: [],
    firstPayees: [],
    typedTail: 8,
  } as const;
  assert.doesNotThrow(() => requireTypedId(plan, " abcdef012345 "));
  assert.throws(
    () => requireTypedId(plan, "abcdef01234"),
    /Type the proposal's short id \(abcdef012345\)/,
  );
  assert.throws(() => requireTypedId(plan, ""), /Nothing was sent/);
});
