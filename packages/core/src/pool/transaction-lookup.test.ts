import assert from "node:assert/strict";
import { test } from "node:test";
import type { Horizon } from "@stellar/stellar-sdk";
import type { PoolClient } from "./client.js";
import { proposalOfTransaction } from "./transaction-lookup.js";

const item = (id: string, network = "testnet") => ({ id, network, treasury: "GT", number: 2 });

const poolOf = (known: Record<string, ReturnType<typeof item>[]>, asked: string[] = []) =>
  ({
    byTransaction: async (hash: string) => {
      asked.push(hash);
      return { items: known[hash] ?? [] };
    },
  }) as unknown as PoolClient;

const horizonOf = (records: Record<string, object>): Horizon.Server =>
  ({
    transactions: () => ({
      transaction: (hash: string) => ({
        call: async () => {
          const r = records[hash];
          if (!r) throw Object.assign(new Error("not found"), { response: { status: 404 } });
          return r;
        },
      }),
    }),
  }) as unknown as Horizon.Server;

const RECORD = {
  hash: "outer",
  ledger_attr: 77,
  created_at: "2027-01-15T08:00:00Z",
  successful: true,
  source_account: "GSRC",
  fee_account: "GFEE",
  fee_charged: 200,
  operation_count: 2,
  memo_type: "text",
  memo: "rent",
  inner_transaction: { hash: "inner" },
};

test("a hash the pool knows gives its proposal and the transaction's own facts", async () => {
  const found = await proposalOfTransaction(
    poolOf({ outer: [item("p1")] }),
    { horizon: horizonOf({ outer: RECORD }) },
    "testnet",
    "outer",
  );
  assert.deepEqual(
    found.proposals.map((p) => p.id),
    ["p1"],
  );
  assert.deepEqual(found.transaction, {
    hash: "outer",
    ledger: 77,
    closedAt: Date.parse("2027-01-15T08:00:00Z") / 1000,
    successful: true,
    sourceAccount: "GSRC",
    feeAccount: "GFEE",
    feeCharged: "200",
    operations: 2,
    memo: { type: "text", value: "rent" },
    innerHash: "inner",
  });
  assert.deepEqual(found.unavailable, []);
});

test("a fee bump is followed to the transaction inside it, and another network's proposal is ignored", async () => {
  const asked: string[] = [];
  const found = await proposalOfTransaction(
    poolOf({ outer: [item("other", "mainnet")], inner: [item("p2")] }, asked),
    { horizon: horizonOf({ outer: RECORD }) },
    "testnet",
    "outer",
  );
  assert.deepEqual(
    found.proposals.map((p) => p.id),
    ["p2"],
  );
  assert.deepEqual(asked, ["outer", "inner"]);
});

test("a source that cannot be read is named and the other still answers", async () => {
  const pool = {
    byTransaction: async () => {
      throw new Error("pool down");
    },
  } as unknown as PoolClient;
  const found = await proposalOfTransaction(
    pool,
    { horizon: horizonOf({ outer: RECORD }) },
    "testnet",
    "outer",
  );
  assert.equal(found.transaction?.ledger, 77);
  assert.match(found.unavailable.join(" "), /pool could not be asked.*pool down/);
  const unknown = await proposalOfTransaction(
    poolOf({}),
    { horizon: horizonOf({}) },
    "testnet",
    "x",
  );
  assert.equal(unknown.transaction, undefined);
  assert.deepEqual(unknown.unavailable, []);
});
