import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, type Horizon, Keypair, nativeToScVal } from "@stellar/stellar-sdk";
import { TESTNET } from "../network.js";
import type { KnownPayee } from "./book.js";
import { readKnownPayees, uniquePayees } from "./known.js";

const TREASURY = Keypair.random().publicKey();
const PAID = Keypair.random().publicKey();

const horizonOf = (records: object[]): Horizon.Server =>
  ({
    payments: () => ({
      forAccount: () => ({
        order: () => ({
          limit: () => ({ call: async () => ({ records, next: async () => ({ records: [] }) }) }),
        }),
      }),
    }),
  }) as unknown as Horizon.Server;

const SMART = Address.contract(Buffer.alloc(32, 3)).toString();
const addr = (a: string): string => new Address(a).toScVal().toXDR("base64");
const transfer = (to: string, n: number, amount = 5n) => ({
  ledger: 700 + n,
  ledgerClosedAt: "2026-12-19T10:00:00Z",
  contractId: Address.contract(Buffer.alloc(32, 5)).toString(),
  id: `${String(n).padStart(19, "0")}-0000000001`,
  txHash: "c".repeat(64),
  topic: [nativeToScVal("transfer", { type: "symbol" }).toXDR("base64"), addr(SMART), addr(to)],
  value: nativeToScVal(amount, { type: "i128" }).toXDR("base64"),
});

/** A node that holds ledgers 600 to 900 and answers getEvents with `events`, remembering what it was asked. */
function nodeWith(events: object[], asked: string[] = []): typeof fetch {
  return (async (_url: unknown, init: { body: string }) => {
    const call = JSON.parse(init.body) as { method: string; params?: { filters?: unknown[] } };
    asked.push(JSON.stringify(call));
    const result =
      call.method === "getHealth"
        ? { latestLedger: 900, oldestLedger: 600 }
        : { events, cursor: "0000000003865470966784-0000000000", latestLedger: 900 };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
  }) as unknown as typeof fetch;
}

test("a smart treasury's known payees come from the transfers out of it that the node holds, never from the pool, and what is older is said", async (t) => {
  const asked: string[] = [];
  const paid = Keypair.random().publicKey();
  const other = Keypair.random().publicKey();
  t.mock.method(
    globalThis,
    "fetch",
    nodeWith([transfer(paid, 1), transfer(other, 2), transfer(paid, 3)], asked),
  );
  const read = await readKnownPayees({}, TESTNET, SMART, "smart");
  assert.deepEqual(
    read.known.map((k) => [k.address, k.source]),
    [
      [paid, "chain"],
      [other, "chain"],
    ],
  );
  assert.deepEqual(read.unavailable, []);
  assert.match(read.notes.join(" "), /ledgers the node still holds \(600 to /);
  // Only what the treasury sent is asked for: a flood of incoming transfers cannot crowd the answer.
  const events = asked.map((a) => JSON.parse(a)).filter((c) => c.method === "getEvents");
  assert.ok(events.length > 0);
  for (const c of events) assert.equal(c.params.filters.length, 1);
});

test("a node that cannot be read is a source that is unavailable, and the check says it ran on less", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("no", { status: 400 }));
  const read = await readKnownPayees({}, TESTNET, SMART, "smart");
  assert.deepEqual(read.known, []);
  assert.match(read.unavailable.join(" "), /the treasury's transfers on the network/);
});

test("a classic treasury reads Horizon and a missing reader is a source that is unavailable", async () => {
  const read = await readKnownPayees(
    {
      horizon: horizonOf([
        { type: "payment", from: TREASURY, to: PAID },
        { type: "payment", from: PAID, to: TREASURY },
      ]),
    },
    TESTNET,
    TREASURY,
    "classic",
  );
  assert.deepEqual(
    read.known.map((k) => [k.address, k.source]),
    [[PAID, "chain"]],
  );
  const none = await readKnownPayees({}, TESTNET, TREASURY, "classic");
  assert.match(none.unavailable.join(" "), /payments on Horizon \(no Horizon reader was given\)/);
});

test("the same address is listed once, but a name from the person's own book is always kept", () => {
  const list: KnownPayee[] = [
    { address: "A", source: "chain" },
    { address: "A", source: "chain" },
    { address: "A", source: "book", name: "Rent" },
  ];
  assert.deepEqual(
    uniquePayees(list).map((k) => k.source),
    ["chain", "book"],
  );
});
