import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isStoredReadToken,
  poolKey,
  type StoredReadToken,
  usableReadTokens,
  withoutReadTokens,
  withReadToken,
} from "./read-token-store.js";

const POOL = "https://pool.example";
const TREASURY = "CABC";
const entry = (n: number, over: Partial<StoredReadToken> = {}): StoredReadToken => {
  const id = n.toString(16).padStart(16, "0");
  return {
    pool: POOL,
    network: "testnet",
    treasury: TREASURY,
    token: `mcr_${id}_${"a".repeat(64)}`,
    id,
    issuer: "GISSUER",
    issuedAt: 1000 + n,
    expiresAt: 5000,
    ...over,
  };
};

test("one pool has one spelling", () => {
  assert.equal(poolKey("HTTPS://Pool.example/"), POOL);
  assert.equal(poolKey("https://pool.example/base//"), "https://pool.example/base");
});

test("an entry is recognised by its fields and its token shape", () => {
  assert.equal(isStoredReadToken(entry(1)), true);
  assert.equal(isStoredReadToken({ ...entry(1), token: "mcr_short" }), false);
  assert.equal(isStoredReadToken({ ...entry(1), expiresAt: "soon" }), false);
  assert.equal(isStoredReadToken(null), false);
});

test("usable tokens are in scope, unexpired, newest first and at most eight", () => {
  const all = [
    ...Array.from({ length: 10 }, (_, i) => entry(i + 1)),
    entry(11, { expiresAt: 100 }),
    entry(12, { treasury: "COTHER" }),
    entry(13, { pool: "https://other.example" }),
    entry(14, { network: "mainnet" }),
  ];
  const scope = { pool: POOL, network: "testnet", treasury: TREASURY };
  const got = usableReadTokens(all, scope, 1500);
  assert.equal(got.length, 8);
  assert.deepEqual(
    got.map((t) => t.issuedAt),
    [1010, 1009, 1008, 1007, 1006, 1005, 1004, 1003],
  );
  const named = usableReadTokens(all, { pool: POOL, network: "testnet" }, 1500).map(
    (t) => t.treasury,
  );
  assert.ok(named.includes("COTHER"));
});

test("keeping a token replaces the same id at the same pool and drops expired ones", () => {
  const old = entry(1);
  const expired = entry(2, { expiresAt: 100 });
  const sameIdOtherPool = entry(1, { pool: "https://other.example" });
  const next = entry(1, { issuedAt: 9999 });
  const got = withReadToken([old, expired, sameIdOtherPool], next, 1500);
  assert.deepEqual(got, [sameIdOtherPool, next]);
});

test("forgetting removes one id, or every token of the treasury", () => {
  const all = [entry(1), entry(2), entry(3, { treasury: "COTHER" })];
  const scope = { pool: POOL, network: "testnet", treasury: TREASURY };
  assert.deepEqual(
    withoutReadTokens(all, scope, entry(1).id).map((t) => t.id),
    [entry(2).id, entry(3).id],
  );
  assert.deepEqual(
    withoutReadTokens(all, scope).map((t) => t.id),
    [entry(3).id],
  );
});
