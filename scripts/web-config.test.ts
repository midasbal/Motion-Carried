import assert from "node:assert/strict";
import { test } from "node:test";
import { contentSecurityPolicy, webOrigins } from "./web-config.js";

test("the default build calls the default pool, the public RPC, the second RPC of the books proof and Horizon", () => {
  const o = webOrigins({});
  assert.deepEqual(o, {
    pool: "https://motion-carried-production.up.railway.app",
    rpc: "https://soroban-testnet.stellar.org",
    rpc2: "https://soroban-rpc.testnet.stellar.gateway.fm",
    horizon: "https://horizon-testnet.stellar.org",
    friendbot: "https://friendbot.stellar.org",
  });
});

test("origins drop the path of a configured address", () => {
  const o = webOrigins({
    VITE_POOL_URL: "https://pool.example/base",
    VITE_RPC_URL: "https://rpc.example/key/abc",
  });
  assert.equal(o.pool, "https://pool.example");
  assert.equal(o.rpc, "https://rpc.example");
  assert.equal(o.rpc2, "https://soroban-rpc.testnet.stellar.gateway.fm");
});

test("naming the second RPC as the only RPC lists it once", () => {
  const o = webOrigins({ VITE_RPC_URL: "https://soroban-rpc.testnet.stellar.gateway.fm" });
  assert.equal(o.rpc2, undefined);
  assert.match(
    contentSecurityPolicy(o),
    /gateway\.fm https:\/\/horizon-testnet\.stellar\.org https:\/\/friendbot\.stellar\.org/,
  );
});

test("a main network build without a pool or RPC lists only Horizon", () => {
  const o = webOrigins({ VITE_NETWORK: "mainnet" });
  assert.deepEqual(o, { horizon: "https://horizon.stellar.org" });
  // The main network's Horizon is listed once, not twice.
  assert.match(contentSecurityPolicy(o), /connect-src 'self' https:\/\/horizon\.stellar\.org;/);
});

test("the policy for the default build is exactly the deployed one", () => {
  assert.equal(
    contentSecurityPolicy(webOrigins({})),
    "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self' https://motion-carried-production.up.railway.app https://soroban-testnet.stellar.org https://soroban-rpc.testnet.stellar.gateway.fm https://horizon-testnet.stellar.org https://friendbot.stellar.org https://horizon.stellar.org; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'",
  );
});

test("an origin named twice is listed once, nothing is inline, and the faucet is listed only where the build names one", () => {
  const csp = contentSecurityPolicy({
    pool: "https://a.example",
    rpc: "https://a.example",
    horizon: "https://h.example",
  });
  assert.match(
    csp,
    /connect-src 'self' https:\/\/a\.example https:\/\/h\.example https:\/\/horizon\.stellar\.org;/,
  );
  assert.doesNotMatch(csp, /'unsafe-(eval|inline)'|friendbot/);
  assert.match(
    contentSecurityPolicy({ horizon: "https://h.example", friendbot: "https://f.example" }),
    /https:\/\/h\.example https:\/\/f\.example/,
  );
  // WebAssembly may be compiled, and that is the only script permission beyond the site's own files.
  assert.match(csp, /script-src 'self' 'wasm-unsafe-eval';/);
});
