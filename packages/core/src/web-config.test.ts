import assert from "node:assert/strict";
import { test } from "node:test";
import { MAINNET, TESTNET } from "./network.js";
import { DEFAULT_TESTNET_POOL, DEFAULT_TESTNET_SECOND_RPC, webSettings } from "./web-config.js";

test("with no settings the web app reads the test network and the default pool", () => {
  const s = webSettings({});
  assert.equal(s.network.name, "testnet");
  assert.equal(s.network.rpcUrl, TESTNET.rpcUrl);
  assert.equal(s.network.horizonUrl, TESTNET.horizonUrl);
  assert.equal(s.poolUrl, DEFAULT_TESTNET_POOL);
});

test("the main network has no default pool and no default RPC", () => {
  const s = webSettings({ VITE_NETWORK: "mainnet" });
  assert.equal(s.network.name, "mainnet");
  assert.equal(s.network.horizonUrl, MAINNET.horizonUrl);
  assert.equal(s.network.rpcUrl, undefined);
  assert.equal(s.poolUrl, undefined);
});

test("named addresses replace the defaults and lose a trailing slash", () => {
  const s = webSettings({
    VITE_NETWORK: "mainnet",
    VITE_POOL_URL: "https://pool.example/",
    VITE_RPC_URL: "https://rpc.example/path",
    VITE_HORIZON_URL: "https://horizon.example",
  });
  assert.equal(s.poolUrl, "https://pool.example");
  assert.equal(s.network.rpcUrl, "https://rpc.example/path");
  assert.equal(s.network.horizonUrl, "https://horizon.example");
});

test("an empty setting counts as not set", () => {
  assert.equal(
    webSettings({ VITE_POOL_URL: "  ", VITE_NETWORK: "" }).poolUrl,
    DEFAULT_TESTNET_POOL,
  );
});

test("a local pool over http is allowed, any other http address is refused", () => {
  assert.equal(
    webSettings({ VITE_POOL_URL: "http://127.0.0.1:8787" }).poolUrl,
    "http://127.0.0.1:8787",
  );
  assert.throws(() => webSettings({ VITE_POOL_URL: "http://pool.example" }), /https address/);
  assert.throws(() => webSettings({ VITE_RPC_URL: "ftp://rpc.example" }), /https address/);
});

test("a setting that is not an address, or that holds a password, is refused", () => {
  assert.throws(() => webSettings({ VITE_HORIZON_URL: "not a url" }), /not a web address/);
  assert.throws(() => webSettings({ VITE_POOL_URL: "https://user:pw@pool.example" }), /user name/);
  assert.throws(() => webSettings({ VITE_NETWORK: "devnet" }), /Unknown network/);
});

test("the test network compares its books with a second RPC, the main network and a same-node build have none", () => {
  assert.equal(webSettings({}).secondRpcUrl, DEFAULT_TESTNET_SECOND_RPC);
  assert.equal(webSettings({ VITE_NETWORK: "mainnet" }).secondRpcUrl, undefined);
  assert.equal(
    webSettings({ VITE_RPC_URL: DEFAULT_TESTNET_SECOND_RPC }).secondRpcUrl,
    undefined,
    "the same node twice proves nothing",
  );
  assert.equal(
    webSettings({ VITE_RPC_URL: "https://rpc.example" }).secondRpcUrl,
    DEFAULT_TESTNET_SECOND_RPC,
  );
});
