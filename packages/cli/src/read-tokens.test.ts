import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { READ_TOKENS_PER_REQUEST } from "@motion-carried/core";
import {
  forgetReadTokens,
  loadReadTokens,
  poolKey,
  readTokensFor,
  type StoredReadToken,
  saveReadToken,
} from "./read-tokens.js";

const NOW = 1_800_000_000;
const A = `C${"A".repeat(55)}`;
const B = `C${"B".repeat(55)}`;

let counter = 0;
const entry = (over: Partial<StoredReadToken> = {}): StoredReadToken => {
  const n = (counter++).toString(16).padStart(16, "0");
  return {
    pool: "https://pool.example",
    network: "testnet",
    treasury: A,
    token: `mcr_${n}_${"7".repeat(64)}`,
    id: n,
    issuer: "GABC",
    issuedAt: NOW - 100,
    expiresAt: NOW + 1000,
    ...over,
  };
};

function scratch(t: { after: (f: () => void) => void }): string {
  const root = mkdtempSync(join(tmpdir(), "carried-tokens-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, "state");
}

test("the token file is mode 600 in a directory made with mode 700", (t) => {
  const dir = scratch(t);
  saveReadToken(dir, entry(), NOW);
  assert.equal(statSync(join(dir, "read-tokens.json")).mode & 0o777, 0o600);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
});

test("tokens are found by pool, network and treasury, unexpired only, newest first", (t) => {
  const dir = scratch(t);
  const old = entry({ issuedAt: NOW - 500 });
  const fresh = entry({ issuedAt: NOW - 10 });
  const expired = entry({ expiresAt: NOW });
  const otherTreasury = entry({ treasury: B });
  const otherPool = entry({ pool: "https://other.example" });
  const otherNetwork = entry({ network: "mainnet" });
  for (const e of [old, fresh, otherTreasury, otherPool, otherNetwork]) saveReadToken(dir, e, NOW);
  // A token that expired before the next save is dropped from the file by it.
  writeFileSync(
    join(dir, "read-tokens.json"),
    JSON.stringify({ tokens: [...loadReadTokens(dir), expired] }),
  );
  const scope = { pool: "https://pool.example", network: "testnet" };
  assert.deepEqual(
    readTokensFor(dir, { ...scope, treasury: A }, NOW).map((x) => x.id),
    [fresh.id, old.id],
  );
  assert.deepEqual(
    readTokensFor(dir, scope, NOW).map((x) => x.id),
    [fresh.id, otherTreasury.id, old.id],
  );
  saveReadToken(dir, entry(), NOW);
  assert.ok(!loadReadTokens(dir).some((x) => x.id === expired.id));
});

test("a request carries at most the newest eight tokens", (t) => {
  const dir = scratch(t);
  for (let i = 0; i < 12; i++) saveReadToken(dir, entry({ issuedAt: NOW - 100 + i }), NOW);
  const got = readTokensFor(dir, { pool: "https://pool.example", network: "testnet" }, NOW);
  assert.equal(got.length, READ_TOKENS_PER_REQUEST);
  assert.equal(got[0]?.issuedAt, NOW - 100 + 11);
});

test("saving a token again replaces it, and forgetting names one token or a whole treasury", (t) => {
  const dir = scratch(t);
  const e = entry();
  saveReadToken(dir, e, NOW);
  saveReadToken(dir, { ...e, expiresAt: NOW + 5000 }, NOW);
  assert.equal(loadReadTokens(dir).length, 1);
  assert.equal(loadReadTokens(dir)[0]?.expiresAt, NOW + 5000);
  const other = entry({ treasury: B });
  const second = entry();
  saveReadToken(dir, other, NOW);
  saveReadToken(dir, second, NOW);
  const scope = { pool: "https://pool.example", network: "testnet", treasury: A };
  assert.equal(forgetReadTokens(dir, scope, second.id), true);
  assert.equal(forgetReadTokens(dir, scope, second.id), false);
  assert.equal(forgetReadTokens(dir, scope), true);
  assert.deepEqual(
    loadReadTokens(dir).map((x) => x.id),
    [other.id],
  );
});

test("a file that cannot be read is an error naming it, and a save never writes over it", (t) => {
  const dir = scratch(t);
  saveReadToken(dir, entry(), NOW);
  const file = join(dir, "read-tokens.json");
  writeFileSync(file, '{"tokens": [{"token": "x"}]}');
  assert.throws(() => loadReadTokens(dir), /read-tokens\.json could not be read/);
  assert.throws(() => saveReadToken(dir, entry(), NOW), /could not be read/);
  writeFileSync(file, "not json");
  assert.throws(
    () => readTokensFor(dir, { pool: "p", network: "testnet" }, NOW),
    /could not be read/,
  );
});

test("a pool is one key however its address is spelled", () => {
  assert.equal(poolKey("HTTPS://Pool.Example/"), "https://pool.example");
  assert.equal(poolKey("https://pool.example:443//"), "https://pool.example");
  assert.equal(poolKey("http://127.0.0.1:8787/base/"), "http://127.0.0.1:8787/base");
});

test("the same token kept for two pools is two entries, and saving it again replaces only its own", (t) => {
  const dir = scratch(t);
  const here = entry();
  saveReadToken(dir, here, NOW);
  saveReadToken(dir, { ...here, pool: "https://other.example" }, NOW);
  saveReadToken(dir, here, NOW);
  assert.deepEqual(
    loadReadTokens(dir)
      .map((x) => x.pool)
      .sort(),
    ["https://other.example", here.pool],
  );
});
