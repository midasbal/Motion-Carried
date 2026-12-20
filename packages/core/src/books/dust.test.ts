import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { dustSendersOfMovements } from "./dust.js";

import type { Movement } from "./types.js";

const dustOnlySendersOfMovements = (m: Movement[]): string[] =>
  dustSendersOfMovements(m).map((d) => d.address);

const tokenId = `C${"A".repeat(55)}`;
const token = `contract:${tokenId}`;
const X = Keypair.random().publicKey();
const Y = Keypair.random().publicKey();
const mv = (n: number, delta: bigint, counterparty: string, asset = "native"): Movement => ({
  id: String(n).padStart(19, "0"),
  source: "events",
  ledger: n,
  closedAt: 0,
  txHash: `${"d".repeat(63)}${n % 10}`,
  asset,
  delta,
  kind: "transfer",
  counterparty,
});

test("dust from X followed by one transfer of 0.0011 XLM from X still flags X", () => {
  // The default dust threshold is 0.001 XLM = 10000 stroops: 11000 stroops is just above it.
  const flagged = dustOnlySendersOfMovements([mv(1, 1n, X), mv(2, 11_000n, X)]);
  assert.deepEqual(flagged, [X]);
  assert.match(
    dustSendersOfMovements([mv(1, 1n, X), mv(2, 11_000n, X)])[0]?.reason ?? "",
    /dust transfer/,
  );
});

test("an address with a real transfer, or one the treasury paid, is not flagged; a flood of dust still is", () => {
  assert.deepEqual(dustOnlySendersOfMovements([mv(1, 1n, X), mv(2, 50_000_000n, X)]), []);
  assert.deepEqual(dustOnlySendersOfMovements([mv(1, 1n, X), mv(2, -5n, X)]), []);
  const flood = Array.from({ length: 50 }, (_, i) => mv(i + 1, 5_000n, Y));
  assert.deepEqual(dustOnlySendersOfMovements(flood), [Y]);
});

test("a sender is named up to exactly ten times the dust line in other transfers, and not above it", () => {
  // Heuristic by design: whoever sends a little over ten times the threshold once is no longer named.
  assert.deepEqual(dustOnlySendersOfMovements([mv(1, 1n, X), mv(2, 100_000n, X)]), [X]);
  assert.deepEqual(dustOnlySendersOfMovements([mv(1, 1n, X), mv(2, 100_001n, X)]), []);
});

test("a token contract nobody vouched for cannot make an address look like a dust sender", () => {
  // Anyone can deploy a token that "transfers" a few units from a victim's address to the treasury.
  const spoof = [mv(1, 1n, X, token), mv(2, 1n, X, token)];
  assert.deepEqual(dustOnlySendersOfMovements(spoof), []);
  assert.deepEqual(
    dustSendersOfMovements(spoof, { verifiedTokens: new Set([tokenId]) }).map((d) => d.address),
    [X],
    "a token the pool or the treasury's own policy vouches for does count",
  );
});

test("dust is measured in the token's own decimals", () => {
  const small = [mv(1, 10n ** 14n, X, token), mv(2, 10n ** 14n, X, token)];
  const verified = new Set([tokenId]);
  assert.deepEqual(
    dustSendersOfMovements(small, { verifiedTokens: verified }).map((d) => d.address),
    [],
    "seven decimals: 10^14 units is a real amount",
  );
  assert.deepEqual(
    dustSendersOfMovements(small, { verifiedTokens: verified, decimals: { [token]: 18 } }).map(
      (d) => d.address,
    ),
    [X],
    "eighteen decimals: the same units are dust",
  );
});
