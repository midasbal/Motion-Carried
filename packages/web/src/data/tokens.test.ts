import assert from "node:assert/strict";
import { test } from "node:test";
import type { StoredReadToken } from "@motion-carried/core";
import { memoryStore, TOKEN } from "./test-support.js";
import { storageOrRefusal, TOKEN_KEY, TokenStore } from "./tokens.js";

const entry = (over: Partial<StoredReadToken> = {}): StoredReadToken => ({
  pool: "https://pool.test",
  network: "testnet",
  treasury: "CTREASURY",
  token: TOKEN,
  id: "1".repeat(16),
  issuer: "GISSUER",
  issuedAt: 10,
  expiresAt: 5000,
  ...over,
});
const scope = { pool: "https://pool.test", network: "testnet", treasury: "CTREASURY" };

test("a token kept for this browser is listed and sent for its treasury only", () => {
  const store = new TokenStore(memoryStore(), memoryStore());
  store.keep(entry(), false, 1000);
  assert.equal(store.list()[0]?.where, "browser");
  assert.deepEqual(store.tokensFor(scope, 1000), [TOKEN]);
  assert.deepEqual(store.tokensFor({ ...scope, treasury: "COTHER" }, 1000), []);
  assert.deepEqual(store.tokensFor(scope, 6000), []);
});

test("a token kept for this tab lives in the session storage and moves there from the browser", () => {
  const local = memoryStore();
  const session = memoryStore();
  const store = new TokenStore(local, session);
  store.keep(entry(), false, 1000);
  store.keep(entry(), true, 1000);
  assert.equal(local.getItem(TOKEN_KEY), null);
  assert.deepEqual(
    store.list().map((t) => t.where),
    ["tab"],
  );
});

test("the stored value has the shape of the command line's file", () => {
  const local = memoryStore();
  new TokenStore(local, memoryStore()).keep(entry(), false, 1000);
  const stored = JSON.parse(local.getItem(TOKEN_KEY) as string);
  assert.equal(stored.format, "motion-carried-read-tokens");
  assert.deepEqual(Object.keys(stored.tokens[0]).sort(), [
    "expiresAt",
    "id",
    "issuedAt",
    "issuer",
    "network",
    "pool",
    "token",
    "treasury",
  ]);
});

test("removing a token forgets it and leaves the others", () => {
  const store = new TokenStore(memoryStore(), memoryStore());
  store.keep(entry(), false, 1000);
  store.keep(
    entry({ id: "2".repeat(16), token: `mcr_${"2".repeat(16)}_${"b".repeat(64)}` }),
    true,
    1000,
  );
  const [first] = store.list();
  store.remove(first as NonNullable<typeof first>);
  assert.equal(store.list().length, 1);
});

test("stored data that cannot be read is a plain sentence and sends no token", () => {
  const local = memoryStore();
  local.setItem(TOKEN_KEY, "{not json");
  const store = new TokenStore(local, memoryStore());
  assert.throws(() => store.list(), /could not be read/);
  assert.deepEqual(store.tokensFor(scope, 1000), []);
  assert.throws(() => store.keep(entry(), false, 1000), /could not be read/);
  assert.equal(local.getItem(TOKEN_KEY), "{not json");
});

test("a browser that refuses storage says so when a token is kept", () => {
  const refusing = storageOrRefusal(() => {
    throw new Error("denied");
  });
  assert.equal(refusing.getItem(TOKEN_KEY), null);
  assert.throws(() => refusing.setItem(TOKEN_KEY, "x"), /does not let the page keep data/);
});
