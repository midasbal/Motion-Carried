import assert from "node:assert/strict";
import { test } from "node:test";
import { applyUpdate, emptyState, mergeGaps } from "./state.js";

test("gaps of the same reason that touch or overlap are joined, so retries cannot grow the list without end", () => {
  const gap = (from: number, to: number, reason = "r") => ({ from, to, reason });
  assert.deepEqual(mergeGaps([gap(10, 20)], [gap(15, 30)]), [gap(10, 30)]);
  assert.deepEqual(mergeGaps([gap(10, 20)], [gap(21, 30)]), [gap(10, 30)]);
  assert.deepEqual(mergeGaps([gap(10, 20)], [gap(40, 50)]), [gap(10, 20), gap(40, 50)]);
  assert.deepEqual(mergeGaps([gap(10, 20)], [gap(15, 30, "other")]), [
    gap(10, 20),
    gap(15, 30, "other"),
  ]);
  let list: ReturnType<typeof mergeGaps> = [];
  for (let i = 0; i < 500; i++) list = mergeGaps(list, [gap(100, 200)]);
  assert.equal(list.length, 1);
});

test("a read that was based on a position the book has since left is not applied", () => {
  const s = emptyState({
    network: "testnet",
    treasury: "GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR",
    kind: "smart",
    fromLedger: 100,
    atCreation: false,
    registeredAt: 1,
  });
  const moved = applyUpdate(s, { movements: [], throughLedger: 500, now: 2 }, 0);
  assert.equal(moved.throughLedger, 500);
  // A second read that started from 0 (two syncs at once) must not move the position backwards or add its gaps.
  const late = applyUpdate(
    moved,
    {
      movements: [],
      basedOn: { throughLedger: 0, fromLedger: 100 },
      throughLedger: 300,
      gaps: [{ from: 100, to: 120, reason: "x" }],
      now: 3,
    },
    0,
  );
  assert.equal(late.throughLedger, 500);
  assert.equal(late.gaps.length, 0);
});
