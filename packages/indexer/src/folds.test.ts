import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type ChainRecording,
  foldToFit,
  type HorizonEffect,
  type HorizonTransaction,
  type Movement,
  movementToJson,
  replayHorizon,
} from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import { MemoryBooks } from "./memory.js";
import { syncUntilCaughtUp } from "./sync.js";

const T = "CCZ2XCUD5ELDAHVLWAJLX3X6GLYWOCC45BXVB26BMINGJPED2EFSLIPP";
const S = Keypair.random().publicKey();
const dust = (n: number): Movement => ({
  id: `${String(n).padStart(19, "0")}-0000000001`,
  source: "events",
  ledger: n,
  closedAt: 1_800_000_000,
  txHash: "a".repeat(64),
  asset: "native",
  delta: 5n,
  kind: "transfer",
  counterparty: S,
});
const total = (rows: readonly { delta: string }[]): bigint =>
  rows.reduce((a, r) => a + BigInt(r.delta), 0n);
const reg = { network: "testnet", treasury: T, kind: "smart", registeredAt: 1 } as const;

test("the same dust read twice, or read again after a book was widened, is counted once", async () => {
  const store = new MemoryBooks();
  await store.registerBook({ ...reg, fromLedger: 150, atCreation: false });
  const apply = async (rows: Movement[], basedOn?: { throughLedger: number; fromLedger: number }) =>
    store.applySync("testnet", T, {
      movements: foldToFit(rows, { room: 100, noiseRoom: 100 }).movements.map(movementToJson),
      throughLedger: 300,
      ...(basedOn ? { basedOn } : {}),
      now: 1,
    });
  await apply([dust(201), dust(202)]);
  await apply([dust(201), dust(202)]);
  const once = await store.movementsOf("testnet", T, { limit: 100 });
  assert.equal(once.length, 1);
  assert.equal(total(once), 10n, "reading the same transfers twice stores them once");
  // The book is widened to start earlier: the folded rows are dropped with the position, and the
  // next read of the wider range brings back every transfer exactly once.
  await store.reviseBook("testnet", T, { fromLedger: 100, atCreation: false });
  assert.equal((await store.movementsOf("testnet", T, { limit: 100 })).length, 0);
  await apply([dust(120), dust(201), dust(202)]);
  const wide = await store.movementsOf("testnet", T, { limit: 100 });
  assert.equal(total(wide), 15n, "three transfers of 5, no more and no fewer");
  assert.equal((await store.getBook("testnet", T))?.movements, wide.length);
});

test("a read that began before the book was widened stores nothing", async () => {
  const store = new MemoryBooks();
  await store.registerBook({ ...reg, fromLedger: 150, atCreation: false });
  await store.reviseBook("testnet", T, { fromLedger: 100, atCreation: false });
  await store.applySync("testnet", T, {
    basedOn: { throughLedger: 0, fromLedger: 150 },
    movements: foldToFit([dust(201), dust(202)], { room: 100, noiseRoom: 100 }).movements.map(
      movementToJson,
    ),
    throughLedger: 300,
    now: 2,
  });
  assert.equal((await store.movementsOf("testnet", T, { limit: 100 })).length, 0);
  assert.equal((await store.getBook("testnet", T))?.throughLedger, 0);
});

test("the flag that a folded row took in transfers above the dust line survives storage", async () => {
  const store = new MemoryBooks();
  await store.registerBook({ ...reg, fromLedger: 100, atCreation: false });
  const flood = Array.from({ length: 30 }, (_, i) => ({
    ...dust(200 + i),
    counterparty: Keypair.random().publicKey(),
    delta: 11_000n,
  }));
  await store.applySync("testnet", T, {
    movements: foldToFit(flood, { room: 10, noiseRoom: 5 }).movements.map(movementToJson),
    throughLedger: 300,
    now: 1,
  });
  const rows = await store.movementsOf("testnet", T, { limit: 100 });
  assert.ok(rows.length > 0 && rows.length <= 10);
  assert.ok(rows.every((r) => r.bulk === true));
  assert.equal(total(rows), 30n * 11_000n);
});

test("reading to the end stops when the time is up, and says the book is not there yet", async () => {
  const store = new MemoryBooks();
  const { state } = await store.registerBook({ ...reg, fromLedger: 100, atCreation: false });
  const rpc = {
    url: "fake://rpc",
    async call<R>(method: string): Promise<R> {
      if (method === "getHealth") return { latestLedger: 1000, oldestLedger: 1 } as R;
      // An RPC that answers but never moves forward.
      return { events: [], cursor: "0000000000000000100-0000000001", latestLedger: 1000 } as R;
    },
  };
  const env = {
    network: { name: "testnet", passphrase: "Test SDF Network ; September 2015", horizonUrl: "x" },
    horizon: { url: "x", get: async () => ({}) },
    rpc,
    now: () => 1,
  } as unknown as Parameters<typeof syncUntilCaughtUp>[0];
  const out = await syncUntilCaughtUp(env, store, state, { seconds: 5 });
  assert.equal(out.reachedEnd, false);
  assert.match(out.state.lastError ?? "", /stopped advancing|did not|could not/i);
});

/** A classic account with one incoming payment in each of `n` ledgers. */
function busy(n: number): { account: string; rec: ChainRecording } {
  const account = Keypair.random().publicKey();
  const effects: HorizonEffect[] = [];
  const transactions: HorizonTransaction[] = [];
  for (let i = 0; i < n; i++) {
    const toid = (BigInt(1000 + i) << 32n) | (1n << 12n);
    transactions.push({
      hash: i.toString(16).padStart(64, "0"),
      paging_token: toid.toString(),
      successful: true,
      ledger: 1000 + i,
      created_at: "2026-01-01T00:00:00Z",
      fee_account: "GOTHER",
      fee_charged: "100",
      source_account: "GOTHER",
    });
    effects.push({
      id: "x",
      paging_token: `${toid + 1n}-1`,
      type: "account_credited",
      account,
      created_at: "2026-01-01T00:00:00Z",
      amount: "1.0000000",
      asset_type: "native",
    });
  }
  return {
    account,
    rec: {
      tip: { latest: 3000, elder: 1 },
      accounts: {
        [account]: { effects, transactions, balances: [], last_modified_ledger: 1, events: [] },
      },
      operations: {},
    },
  };
}

test("reading a long account takes several passes; with room for them it reaches the end, with none it says how far it got", async () => {
  const { account, rec } = busy(450);
  const make = async () => {
    const store = new MemoryBooks();
    const { state } = await store.registerBook({
      network: "testnet",
      treasury: account,
      kind: "classic",
      fromLedger: 0,
      atCreation: false,
      registeredAt: 1,
    });
    return { store, state };
  };
  const env = {
    network: { name: "testnet", passphrase: "Test SDF Network ; September 2015", horizonUrl: "x" },
    horizon: replayHorizon(rec),
    now: () => 1,
    budget: { pages: 3, seconds: 25 },
  } as unknown as Parameters<typeof syncUntilCaughtUp>[0];
  const whole = await make();
  const done = await syncUntilCaughtUp(env, whole.store, whole.state, { seconds: 60 });
  assert.equal(done.reachedEnd, true);
  assert.equal(
    (await whole.store.movementsOf("testnet", account, { limit: 1000 })).length,
    450,
    "every payment, once",
  );
  const short = await make();
  const cut = await syncUntilCaughtUp(env, short.store, short.state, { seconds: 0 });
  assert.equal(cut.reachedEnd, false);
  assert.ok(cut.state.throughLedger > 0 && cut.state.throughLedger < cut.chainLedger);
  assert.equal(cut.chainLedger, 3000);
});
