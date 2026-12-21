import assert from "node:assert/strict";
import { test } from "node:test";
import { jsonGet, type PoolClient, PoolError, ReadRefused, TESTNET } from "@motion-carried/core";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { BooksNotKept, loadBooks } from "./load.js";
import type { BooksEnv } from "./sync.js";

const env: BooksEnv = { network: TESTNET, horizon: jsonGet("http://127.0.0.1:1"), now: () => 1 };
const base = { readers: {}, seconds: 1 };

test("a smart treasury cannot be read without an RPC, and the refusal is a sentence", async () => {
  const smart = StrKey.encodeContract(new Uint8Array(32).fill(1));
  await assert.rejects(loadBooks(env, smart, base), (e: unknown) => {
    return e instanceof ReadRefused && /needs a Soroban RPC/.test(e.message);
  });
});

test("a pool that keeps no books for the treasury says so with what is needed to ask it to", async () => {
  const classic = Keypair.random().publicKey();
  const client = {
    bookStatus: async () => {
      throw new PoolError("not_found", "no books");
    },
  } as unknown as PoolClient;
  await assert.rejects(
    loadBooks(env, classic, { ...base, pool: { client, url: "http://pool.test" } }),
    (e: unknown) => e instanceof BooksNotKept && e.treasury === classic && e.smart === false,
  );
});
