import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { dustSendersOfMovements } from "./statement.js";

const dustOnlySendersOfMovements = (m: Movement[]): string[] =>
  dustSendersOfMovements(m).map((d) => d.address);

import type { Movement } from "./types.js";

const X = Keypair.random().publicKey();
const Y = Keypair.random().publicKey();
const mv = (n: number, delta: bigint, counterparty: string): Movement => ({
  id: String(n).padStart(19, "0"),
  source: "events",
  ledger: n,
  closedAt: 0,
  txHash: `${"d".repeat(63)}${n % 10}`,
  asset: "native",
  delta,
  kind: "transfer",
  counterparty,
});

test("M3: dust from X followed by one transfer of 0.0011 XLM from X still flags X", () => {
  // The default dust threshold is 0.001 XLM = 10000 stroops: 11000 stroops is just above it.
  const flagged = dustOnlySendersOfMovements([mv(1, 1n, X), mv(2, 11_000n, X)]);
  assert.deepEqual(flagged, [X]);
  assert.match(
    dustSendersOfMovements([mv(1, 1n, X), mv(2, 11_000n, X)])[0]?.reason ?? "",
    /dust transfer/,
  );
});

test("M3: an address with a real transfer, or one the treasury paid, is not flagged; a flood of dust still is", () => {
  assert.deepEqual(dustOnlySendersOfMovements([mv(1, 1n, X), mv(2, 50_000_000n, X)]), []);
  assert.deepEqual(dustOnlySendersOfMovements([mv(1, 1n, X), mv(2, -5n, X)]), []);
  const flood = Array.from({ length: 50 }, (_, i) => mv(i + 1, 5_000n, Y));
  assert.deepEqual(dustOnlySendersOfMovements(flood), [Y]);
});
