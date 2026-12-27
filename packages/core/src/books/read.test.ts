import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { loadFixture } from "../fixtures.js";
import type { HorizonEffect, HorizonTransaction } from "./effects.js";
import {
  classicStartsAtCreation,
  type JsonGet,
  jsonGet,
  jsonRpc,
  scanClassicAccount,
  scanTreasuryEvents,
} from "./read.js";
import { type ChainRecording, replayHorizon, replayRpc } from "./replay.js";

const fixture = loadFixture<ChainRecording & { accounts: Record<string, { label: string }> }>(
  "books-classic.json",
) as ChainRecording & { accounts: Record<string, { label: string }> };
const idOf = (label: string): string => {
  const hit = Object.entries(fixture.accounts).find(([, v]) => v.label === label);
  if (!hit) throw new Error(`no ${label}`);
  return hit[0];
};

/** An account with one incoming payment in each of `n` ledgers, each in its own transaction. */
function busyAccount(n: number): { account: string; rec: ChainRecording } {
  const account = Keypair.random().publicKey();
  const effects: HorizonEffect[] = [];
  const transactions: HorizonTransaction[] = [];
  for (let i = 0; i < n; i++) {
    const ledger = 1000 + i;
    const txToid = (BigInt(ledger) << 32n) | (1n << 12n);
    transactions.push({
      hash: i.toString(16).padStart(64, "0"),
      paging_token: txToid.toString(),
      successful: true,
      ledger,
      created_at: "2026-01-01T00:00:00Z",
      fee_account: Keypair.random().publicKey(),
      fee_charged: "100",
      source_account: "G-OTHER",
    });
    effects.push({
      id: "x",
      paging_token: `${txToid + 1n}-1`,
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
      tip: { latest: 5000, elder: 1 },
      accounts: {
        [account]: { effects, transactions, balances: [], last_modified_ledger: 1, events: [] },
      },
      operations: {},
    },
  };
}

/** Horizon that counts what it is asked for. */
function counting(inner: JsonGet): { h: JsonGet; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    h: {
      url: inner.url,
      get: async <T>(path: string): Promise<T> => {
        calls.push(path.split("?")[0] ?? path);
        return inner.get<T>(path);
      },
    },
  };
}

test("a busy account's transactions are named by operation pages, never one request each", async () => {
  const { account, rec } = busyAccount(450);
  const { h, calls } = counting(replayHorizon(rec));
  const moves = [];
  let cursors = {};
  let through = 0;
  for (let pass = 0; pass < 6; pass++) {
    const scan = await scanClassicAccount(h, account, cursors, {
      maxPages: 6,
      priorThrough: through,
    });
    moves.push(...scan.movements.filter((m) => m.kind === "transfer"));
    cursors = scan.cursors;
    through = scan.throughLedger;
    if (scan.complete) break;
  }
  assert.equal(moves.length, 450, "every payment is read once");
  assert.equal(new Set(moves.map((m) => m.id)).size, 450);
  assert.ok(
    moves.every((m) => /^[0-9a-f]{64}$/.test(m.txHash)),
    "each carries its transaction's hash",
  );
  const single = calls.filter((c) => /^\/operations\//.test(c)).length;
  assert.equal(single, 0, "no operation was looked up by itself");
  assert.ok(calls.length < 40, `${calls.length} requests for 450 transactions`);
});

test("a read that ends mid-way stores nothing it cannot name and the next read resumes before it", async () => {
  // Account B owned offers that others filled: those operations are only named when asked for by id.
  const id = idOf("B");
  const h = replayHorizon(fixture);
  const whole = await scanClassicAccount(h, id);
  const none = await scanClassicAccount(h, id, {}, { maxLookups: 0 });
  assert.equal(none.complete, false);
  assert.ok(none.movements.length < whole.movements.length);
  assert.ok(none.throughLedger < whole.throughLedger);
  const rest = await scanClassicAccount(h, id, none.cursors, { priorThrough: none.throughLedger });
  const ids = new Set([...none.movements, ...rest.movements].map((m) => m.id));
  assert.equal(ids.size, whole.movements.length, "the two reads together are the whole read");
  assert.equal(rest.complete, true);
});

test("the counterparty of a transfer comes from the operations listing", async () => {
  const { account, rec } = busyAccount(3);
  const acct = rec.accounts[account];
  assert.ok(acct);
  const sender = Keypair.random().publicKey();
  const inner = replayHorizon(rec);
  const h: JsonGet = {
    url: inner.url,
    get: async <T>(path: string): Promise<T> => {
      const got = await inner.get<{ _embedded?: { records: Record<string, unknown>[] } }>(path);
      if (/\/operations\?/.test(path)) {
        for (const r of got._embedded?.records ?? []) r.from = sender;
      }
      return got as T;
    },
  };
  const scan = await scanClassicAccount(h, account);
  const transfers = scan.movements.filter((m) => m.kind === "transfer");
  assert.equal(transfers.length, 3);
  assert.ok(transfers.every((m) => m.counterparty === sender));
});

test("a classic account's history either begins with its creation or it does not", async () => {
  const h = replayHorizon(fixture);
  assert.equal(await classicStartsAtCreation(h, idOf("B")), true);
  const { account, rec } = busyAccount(2);
  assert.equal(await classicStartsAtCreation(replayHorizon(rec), account), false);
});

test("a request that never gets an answer is given up on, with a plain error", async () => {
  const server = createServer(() => {
    // Accepts the request and never answers it.
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const { port } = server.address() as { port: number };
    const started = Date.now();
    await assert.rejects(jsonGet(`http://127.0.0.1:${port}`, 150).get("/"), /timeout|aborted/i);
    assert.ok(Date.now() - started < 10_000, "it does not wait for the network's own limit");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("an answer larger than the cap is not read on, from the RPC and from Horizon, and a smaller one is read as before", {
  timeout: 30_000,
}, async () => {
  const big = `{"result":"${"x".repeat(5000)}"}`;
  const small = '{"result":"ok"}';
  let streamed = false;
  const server = createServer((req, res) => {
    if (req.url === "/small") {
      res.setHeader("content-type", "application/json");
      res.end(small);
    } else if (req.url === "/chunked") {
      // No length is announced: the cap has to hold while the body arrives.
      res.setHeader("content-type", "application/json");
      res.write('{"result":"');
      let sent = 0;
      const more = (): void => {
        // Each write yields to the event loop (a write callback chain does not: on Node 24 and
        // later it never lets the close of the reader's connection be seen, and spins). The body
        // is bounded, so a reader that ignored the cap would finish and fail the test, not hang it.
        if (res.destroyed || res.writableEnded || req.socket.destroyed) return;
        if (sent >= 4 * 1024 * 1024) {
          res.end('"}');
          return;
        }
        streamed = true;
        sent += 2000;
        if (res.write("y".repeat(2000))) setImmediate(more);
        else res.once("drain", more);
      };
      more();
    } else {
      res.setHeader("content-type", "application/json");
      res.end(big);
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const { port } = server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;
    await assert.rejects(jsonRpc(base, 5000, 1000).call("x"), /The RPC answered with more than/);
    await assert.rejects(jsonGet(base, 5000, 1000).get("/big"), /Horizon answered with more than/);
    await assert.rejects(
      jsonGet(`${base}`, 5000, 1000).get("/chunked"),
      /Horizon answered with more than/,
    );
    assert.equal(streamed, true);
    assert.equal(
      await jsonGet(base, 5000, 1000)
        .get("/small")
        .then((b) => (b as { result: string }).result),
      "ok",
    );
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("an RPC whose cursor stops moving before the chain's end is an error, never a complete read", async () => {
  const stuck = {
    url: "fake://rpc",
    async call<T>(method: string): Promise<T> {
      if (method === "getHealth") return { latestLedger: 900, oldestLedger: 1 } as T;
      return { events: [], cursor: "0000000000000000100-0000000001", latestLedger: 900 } as T;
    },
  };
  await assert.rejects(
    scanTreasuryEvents(stuck, Keypair.random().publicKey(), "x", 50).then(
      () => undefined,
      (e) => {
        throw e;
      },
    ),
    /stopped advancing at ledger/,
  );
  // An honest short read still completes: the cursor reaches the chain's end.
  const honest = replayRpc([], { latestLedger: 900, oldestLedger: 1 });
  const scan = await scanTreasuryEvents(honest, Keypair.random().publicKey(), "x", 50);
  assert.equal(scan.throughLedger, 900);
});
