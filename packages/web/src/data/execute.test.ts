import assert from "node:assert/strict";
import { test } from "node:test";
import {
  executeWithPageKey,
  executeWithWallet,
  finishExecutorPaste,
  loadExecute,
  PAGE_KEY_SENTENCE,
  pageKeyRefusal,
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

test("a key made in the page is offered on the test network only and never asks for a secret", async () => {
  assert.equal(pageKeyRefusal(testApp(fakePool({}))), undefined);
  const pool = fakePool({});
  const main = testApp(pool, undefined, { VITE_NETWORK: "mainnet" });
  assert.match(pageKeyRefusal(main) ?? "", /only reads from mainnet/);
  await assert.rejects(executeWithPageKey(main, ID, "x"), /only reads from mainnet/);
  assert.deepEqual(pool.calls, []);
  // The sentence says what the key is and who authorizes the payment.
  assert.match(PAGE_KEY_SENTENCE, /never a signer/);
  assert.match(PAGE_KEY_SENTENCE, /approvals, not the key, authorize/);
});
