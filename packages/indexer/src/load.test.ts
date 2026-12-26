import assert from "node:assert/strict";
import { test } from "node:test";
import { jsonGet, type PoolClient, PoolError, ReadRefused, TESTNET } from "@motion-carried/core";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { BooksNotKept, loadBooks, openBooksEnv, poisoningNotes } from "./load.js";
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

test("the second RPC is kept when the caller names its own first one, and left out when it is the same node or turned off", async () => {
  const own = "https://rpc.example.test";
  const second = "https://soroban-rpc.testnet.stellar.gateway.fm";
  const answers = (url: string) => url === own;
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    assert.ok(answers(url), `only the caller's RPC is asked, not ${url}`);
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { passphrase: TESTNET.passphrase } }),
      { headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  try {
    assert.equal((await openBooksEnv(TESTNET, () => 1, own)).rpc2?.url, second);
    assert.equal((await openBooksEnv(TESTNET, () => 1, own, false)).rpc2, undefined);
    assert.equal((await openBooksEnv(TESTNET, () => 1, own, own)).rpc2, undefined);
    assert.equal(
      (await openBooksEnv(TESTNET, () => 1, own, "https://other.example.test")).rpc2?.url,
      "https://other.example.test",
    );
  } finally {
    globalThis.fetch = real;
  }
  assert.equal((await openBooksEnv(TESTNET, () => 1)).rpc2?.url, second);
  assert.equal(
    (await openBooksEnv(TESTNET, () => 1, undefined, TESTNET.rpcUrl)).rpc2,
    undefined,
    "the same node as the first proves nothing",
  );
});

const statementWith = (lines: { who: string; delta: string; dust: boolean }[]) =>
  ({
    assets: [
      {
        asset: "native",
        dust: { threshold: "10000" },
        lines: lines.map((l) => ({
          dust: l.dust,
          movement: { counterparty: l.who, delta: l.delta },
        })),
      },
    ],
  }) as unknown as Parameters<typeof poisoningNotes>[1];

test("the look-alike comparison reads the treasury's payees only when some address sent nothing but dust", async () => {
  let asked = 0;
  const known = async () => {
    asked += 1;
    return [];
  };
  assert.deepEqual(await poisoningNotes(known, statementWith([])), []);
  assert.deepEqual(
    await poisoningNotes(
      known,
      statementWith([{ who: Keypair.random().publicKey(), delta: "50000000", dust: false }]),
    ),
    [],
  );
  assert.equal(asked, 0, "no address to compare, so the chain was not read for payees");
  await poisoningNotes(
    known,
    statementWith([{ who: Keypair.random().publicKey(), delta: "1", dust: true }]),
  );
  assert.equal(asked, 1, "a dust sender needs the payees to be compared with");
});
