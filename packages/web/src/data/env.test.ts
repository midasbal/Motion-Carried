import assert from "node:assert/strict";
import { test } from "node:test";
import { webSettings } from "@motion-carried/core";
import { makeAppEnv } from "./env.js";
import { browserSentNotes } from "./sent-notes.js";
import { fakePool, memoryStore, TOKEN, testApp } from "./test-support.js";
import { TokenStore } from "./tokens.js";

test("a read of a treasury sends the tokens saved for it, and no other", async () => {
  const pool = fakePool({ "/v1/treasuries/CT/events": { items: [] } });
  const app = testApp(pool);
  app.tokens.keep(
    {
      pool: "https://pool.test",
      network: "testnet",
      treasury: "CT",
      token: TOKEN,
      id: "1".repeat(16),
      issuer: "G",
      issuedAt: 1,
      expiresAt: 5000,
    },
    false,
    1000,
  );
  await app.client(false).events("CT");
  await app.client(false).events("CT", { limit: 5 });
  assert.equal(pool.calls[0]?.authorization, `Bearer ${TOKEN}`);
  assert.equal(pool.calls[1]?.authorization, `Bearer ${TOKEN}`);
});

test("a read with no token saved sends none", async () => {
  const pool = fakePool({ "/v1/treasuries/CT/events": { items: [] } });
  await testApp(pool).client(false).events("CT");
  assert.equal(pool.calls[0]?.authorization, undefined);
});

test("a main network build with no pool says so instead of asking a pool", () => {
  const app = makeAppEnv(
    webSettings({ VITE_NETWORK: "mainnet" }),
    new TokenStore(memoryStore(), memoryStore()),
    { notes: browserSentNotes(memoryStore()) },
  );
  assert.throws(() => app.client(), /no pool configured for the mainnet/);
  assert.equal(app.readers.rpc, undefined);
});

test("every read of a page goes through one pool client, so a pool that goes back to an older version of a proposal is caught across reads", () => {
  const app = testApp(fakePool({}));
  assert.equal(app.client(false), app.client(false));
  assert.equal(app.client(), app.client(true));
  assert.notEqual(app.client(true), app.client(false), "the one that checks the chain is its own");
  assert.notEqual(
    app.client(false, ["a-token"]),
    app.client(false, ["a-token"]),
    "a read with a token of its own is not shared",
  );
});
