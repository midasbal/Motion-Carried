import assert from "node:assert/strict";
import { test } from "node:test";
import { byLedgerOrder } from "./statement.js";
import type { Movement } from "./types.js";

const row = (id: string, ledger = 100): Movement => ({
  id,
  source: "effects",
  ledger,
  closedAt: 0,
  txHash: "a".repeat(64),
  asset: "native",
  delta: 1n,
  kind: "transfer",
});

test("within a ledger the rows follow the transaction, the operation and the effect, as numbers", () => {
  // Horizon's paging tokens are not padded: as text "-10" would sort before "-2".
  const sorted = [
    row("275507145422983169-10"),
    row("275507145422983169-2"),
    row("275507145422983170-1"),
    row("275507145422983169-1"),
  ].sort(byLedgerOrder);
  assert.deepEqual(
    sorted.map((m) => m.id),
    [
      "275507145422983169-1",
      "275507145422983169-2",
      "275507145422983169-10",
      "275507145422983170-1",
    ],
  );
});

test("a transaction's fee comes before what its operations did, and a folded row comes last in its ledger", () => {
  const txToid = 275507145422979072n;
  const sorted = [
    row(`${txToid + 1n}-1`),
    row("fold:00ff00ff00ff00ff00ff00ff"),
    row(`${String(txToid).padStart(19, "0")}-fee`),
  ].sort(byLedgerOrder);
  assert.deepEqual(
    sorted.map((m) => m.id),
    [
      `${String(txToid).padStart(19, "0")}-fee`,
      `${txToid + 1n}-1`,
      "fold:00ff00ff00ff00ff00ff00ff",
    ],
  );
});

test("an earlier ledger always comes first, whatever the ids say", () => {
  const sorted = [row("9-1", 101), row("99999999999999999999-1", 100)].sort(byLedgerOrder);
  assert.deepEqual(
    sorted.map((m) => m.ledger),
    [100, 101],
  );
});
