import assert from "node:assert/strict";
import { test } from "node:test";
import type { Horizon } from "@stellar/stellar-sdk";
import type { PoolClient } from "../pool/client.js";
import { linkProposals } from "./links.js";
import type { Statement } from "./statement.js";

test("a classic payout sent inside a fee-bump is linked to its proposal through the inner transaction's hash", async () => {
  const seen: string[] = [];
  const client = {
    byTransaction: async (hash: string) => {
      seen.push(hash);
      return {
        items:
          hash === "inner" ? [{ id: "prop1", number: 3, treasury: "GT", network: "testnet" }] : [],
      };
    },
  } as unknown as PoolClient;
  const horizon = {
    transactions: () => ({
      transaction: (hash: string) => ({
        call: async () => (hash === "outer" ? { inner_transaction: { hash: "inner" } } : {}),
      }),
    }),
  } as unknown as Horizon.Server;
  const st = {
    treasury: "GT",
    network: "testnet",
    kind: "classic",
    assets: [
      {
        lines: [
          { movement: { delta: "-50", kind: "payment", txHash: "outer" } },
          { movement: { delta: "-20", kind: "payment", txHash: "plain" } },
        ],
      },
    ],
  } as unknown as Statement;
  const { links, lookedUp } = await linkProposals(client, { horizon }, st, true);
  assert.equal(lookedUp, true);
  assert.deepEqual(links.get("outer"), { id: "prop1", number: 3 });
  assert.equal(links.has("plain"), false, "a payment the pool does not know stays outside");
  assert.deepEqual(seen.sort(), ["inner", "outer", "plain"]);
});
