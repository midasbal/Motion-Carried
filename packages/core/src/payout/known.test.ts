import assert from "node:assert/strict";
import { test } from "node:test";
import { type Horizon, Keypair } from "@stellar/stellar-sdk";
import type { PoolClient } from "../pool/client.js";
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

test("a pool that cannot be reached is named and the chain's payments still count", async () => {
  const read = await readKnownPayees(
    () => {
      throw new Error("Give the pool with --pool URL");
    },
    {
      horizon: horizonOf([
        { type: "payment", from: TREASURY, to: PAID },
        { type: "payment", from: PAID, to: TREASURY },
      ]),
    },
    TREASURY,
    "classic",
  );
  assert.deepEqual(
    read.known.map((k) => [k.address, k.source]),
    [[PAID, "chain"]],
  );
  assert.deepEqual(read.unavailable, [
    "the pool's executed proposals (Give the pool with --pool URL)",
  ]);
});

test("a smart treasury reads no Horizon payments, and a missing reader is a source that is unavailable", async () => {
  const pool = { list: async () => ({ items: [] }) } as unknown as PoolClient;
  const smart = await readKnownPayees(() => pool, {}, "C1", "smart");
  assert.deepEqual(smart, { known: [], notes: [], unavailable: [] });
  const classic = await readKnownPayees(() => pool, {}, TREASURY, "classic");
  assert.match(
    classic.unavailable.join(" "),
    /payments on Horizon \(no Horizon reader was given\)/,
  );
});

test("the same address is listed once, but a name from the person's own book is always kept", () => {
  const list: KnownPayee[] = [
    { address: "A", source: "pool" },
    { address: "A", source: "chain" },
    { address: "A", source: "book", name: "Rent" },
  ];
  assert.deepEqual(
    uniquePayees(list).map((k) => k.source),
    ["pool", "book"],
  );
});
