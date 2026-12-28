import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type BookStatus,
  type ChainRecording,
  type JsonRpc,
  type PoolClient,
  ReadRefused,
  renderStatement,
  replayHorizon,
  replayRpc,
  TESTNET,
} from "@motion-carried/core";
import { loadFixture } from "@motion-carried/core/fixtures";
import { nativeToScVal, StrKey } from "@stellar/stellar-sdk";
import { loadBooks } from "./load.js";
import { MemoryBooks } from "./memory.js";
import { type BooksEnv, syncBook } from "./sync.js";

const rec = loadFixture<ChainRecording>("books-classic.json");
const TREASURY = StrKey.encodeContract(new Uint8Array(32).fill(7));
const CREATION_TX = "ab".repeat(32);
const CREATED = 6319900;
const LATEST = 6320065;

/** A node that keeps ledgers from `oldest` on, so the creation transaction and everything before it is gone. */
function node(oldest: number, balances: bigint[] = [0n]): JsonRpc {
  let read = 0;
  const base = replayRpc([], { latestLedger: LATEST, oldestLedger: oldest });
  return {
    url: "https://rpc.example",
    call: <T>(method: string, params?: unknown): Promise<T> => {
      if (method === "getTransaction") return Promise.resolve({ status: "NOT_FOUND" } as T);
      if (method === "simulateTransaction") {
        return Promise.resolve({
          results: [
            {
              xdr: nativeToScVal(balances[read++ % balances.length], { type: "i128" }).toXDR(
                "base64",
              ),
            },
          ],
          latestLedger: LATEST,
        } as T);
      }
      return base.call<T>(method, params);
    },
  };
}

/** The pool that read these books while the node still held their start, as its own answers would give them. */
async function poolOf(): Promise<PoolClient> {
  const early = replayRpc([], { latestLedger: LATEST, oldestLedger: 6319000 });
  const store = new MemoryBooks();
  const { state } = await store.registerBook({
    network: "testnet",
    treasury: TREASURY,
    kind: "smart",
    fromLedger: CREATED,
    atCreation: true,
    creationTx: CREATION_TX,
    registeredAt: 1,
  });
  const env: BooksEnv = {
    network: TESTNET,
    horizon: replayHorizon(rec),
    now: () => 1000,
    rpc: early,
  };
  const synced = await syncBook(env, store, state);
  const movements = await store.movementsOf("testnet", TREASURY, { limit: 100_000 });
  const status = {
    network: "testnet",
    treasury: TREASURY,
    kind: "smart",
    fromLedger: CREATED,
    atCreation: true,
    creationTx: CREATION_TX,
    registeredAt: 1,
    throughLedger: synced.throughLedger,
    movements: movements.length,
    gaps: [],
    unknownEffects: [],
    lastSyncAt: 1000,
    crossChecks: [],
    authority: [],
    version: 1,
    serverTime: 1000,
  } as unknown as BookStatus;
  return {
    bookStatus: async () => status,
    movements: async () => movements,
  } as unknown as PoolClient;
}

test("books the pool kept, read after the node's window has passed the creation, say the opening is the pool's word and still prove the rest", async () => {
  const env: BooksEnv = {
    network: TESTNET,
    horizon: replayHorizon(rec),
    now: () => 2000,
    rpc: node(6320000),
  };
  const loaded = await loadBooks(env, TREASURY, {
    readers: {},
    seconds: 5,
    approvers: false,
    pool: { client: await poolOf(), url: "http://pool.test" },
  });
  const text = renderStatement(loaded.statement, 5);
  assert.match(
    text,
    /Opening: zero, at its creation \(stated by the pool: the creation transaction is no longer on the RPC/,
  );
  assert.match(text, /^PROVEN: /m);
  assert.match(text, /The opening, zero at the treasury's creation, is the pool's word/);
  assert.match(text, /that one fact cannot be checked here/);
  assert.match(text, /Every movement after it is summed here against the chain's balance/);
  assert.equal(loaded.statement.proven, true);
  assert.equal(
    loaded.statement.opening.kind === "creation" && loaded.statement.opening.fromPool,
    true,
  );
  assert.ok(loaded.statement.notes.some((n) => /no longer on the RPC/.test(n)));
});

test("books read from the chain after the window passed the creation are refused with the reason, or say the opening is not known and which ledgers are not covered", async () => {
  const env: BooksEnv = {
    network: TESTNET,
    horizon: replayHorizon(rec),
    now: () => 2000,
    rpc: node(6320000),
  };
  await assert.rejects(
    loadBooks(env, TREASURY, {
      readers: {},
      seconds: 5,
      approvers: false,
      creationTx: CREATION_TX,
    }),
    (e: unknown) =>
      e instanceof ReadRefused &&
      /does not show this transaction/.test(e.message) &&
      /about seven days/.test(e.message) &&
      /checkpoint/.test(e.message),
  );
  const noTx = await loadBooks(env, TREASURY, { readers: {}, seconds: 5, approvers: false });
  const text = renderStatement(noTx.statement, 5);
  assert.match(text, /Opening: not known, so nothing can be proved without a checkpoint/);
  assert.match(text, /^NOT PROVEN/m);
  assert.match(text, /ledgers 1 to 6319999 \(the account's creation was not read from the chain/);
  assert.doesNotMatch(text, /FAILED|MISMATCH/);
});
