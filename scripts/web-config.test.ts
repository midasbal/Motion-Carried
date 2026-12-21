import assert from "node:assert/strict";
import { test } from "node:test";
import { contentSecurityPolicy, webOrigins } from "./web-config.js";

test("the default build calls the default pool, the public RPC and Horizon", () => {
  const o = webOrigins({});
  assert.deepEqual(o, {
    pool: "https://motion-carried-production.up.railway.app",
    rpc: "https://soroban-testnet.stellar.org",
    horizon: "https://horizon-testnet.stellar.org",
  });
});

test("origins drop the path of a configured address", () => {
  const o = webOrigins({
    VITE_POOL_URL: "https://pool.example/base",
    VITE_RPC_URL: "https://rpc.example/key/abc",
  });
  assert.equal(o.pool, "https://pool.example");
  assert.equal(o.rpc, "https://rpc.example");
});

test("a main network build without a pool or RPC lists only Horizon", () => {
  const o = webOrigins({ VITE_NETWORK: "mainnet" });
  assert.deepEqual(o, { horizon: "https://horizon.stellar.org" });
  assert.match(contentSecurityPolicy(o), /connect-src 'self' https:\/\/horizon\.stellar\.org;/);
});

test("the policy for the default build is exactly the deployed one", () => {
  assert.equal(
    contentSecurityPolicy(webOrigins({})),
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self' https://motion-carried-production.up.railway.app https://soroban-testnet.stellar.org https://horizon-testnet.stellar.org; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'",
  );
});

test("an origin named twice is listed once, and nothing is inline or funded", () => {
  const csp = contentSecurityPolicy({
    pool: "https://a.example",
    rpc: "https://a.example",
    horizon: "https://h.example",
  });
  assert.match(csp, /connect-src 'self' https:\/\/a\.example https:\/\/h\.example;/);
  assert.doesNotMatch(csp, /unsafe-|friendbot/);
});
