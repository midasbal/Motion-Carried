import assert from "node:assert/strict";
import { test } from "node:test";
import { highestOpen, type SlotChunk, slotAdvice, slotCollision, slotsOf } from "./slots.js";

const NOW = 1_000;
const chunk = (
  proposal: string,
  n: number,
  sequence: bigint,
  extra: Partial<SlotChunk> = {},
): SlotChunk => ({
  proposal: proposal.padEnd(12, "0"),
  chunk: n,
  sequence,
  maxTime: NOW + 100,
  state: "pending",
  ...extra,
});
const by = (rows: ReturnType<typeof slotsOf>, p: string, n = 1) =>
  rows.find((r) => r.proposal.startsWith(p) && r.chunk === n);

test("slots are counted from the account's sequence number: next, waiting, and the numbers in between", () => {
  const rows = slotsOf(
    [chunk("aaa", 1, 11n), chunk("aaa", 2, 12n), chunk("bbb", 1, 14n)],
    10n,
    NOW,
  );
  assert.deepEqual(
    rows.map((r) => [r.slot, r.status]),
    [
      [1, "next"],
      [2, "waits"],
      [4, "waits"],
    ],
  );
  assert.match(by(rows, "aaa", 2)?.message ?? "", /Waits for slot 1 to be used first/);
  assert.match(
    by(rows, "bbb")?.message ?? "",
    /Waits for slot 3, which no open proposal is prepared for/,
  );
});

test("two open chunks on one number compete: only one can ever run", () => {
  const rows = slotsOf([chunk("aaa", 1, 11n), chunk("bbb", 1, 11n)], 10n, NOW);
  assert.equal(by(rows, "aaa")?.status, "competes");
  assert.match(by(rows, "aaa")?.message ?? "", /only one of them can ever run/);
  assert.deepEqual(by(rows, "aaa")?.rivals, ["bbb000000000 chunk 1"]);
});

test("a used number, an expired chunk, a closed proposal and a run chunk are told apart", () => {
  const rows = slotsOf(
    [
      chunk("aaa", 1, 9n),
      chunk("bbb", 1, 11n, { maxTime: NOW - 1 }),
      chunk("ccc", 1, 12n, { closed: true }),
      chunk("ddd", 1, 10n, { state: "executed" }),
      chunk("eee", 1, 13n, { state: "consumed" }),
    ],
    10n,
    NOW,
  );
  assert.deepEqual(
    rows.map((r) => r.status),
    ["taken", "expired", "closed", "executed", "taken"],
  );
});

test("an abandoned slot that blocks later chunks gets the two ways out", () => {
  const rows = slotsOf(
    [chunk("aaa", 1, 11n, { maxTime: NOW - 1 }), chunk("bbb", 1, 12n)],
    10n,
    NOW,
  );
  assert.equal(by(rows, "bbb")?.status, "waits");
  assert.match(
    by(rows, "bbb")?.message ?? "",
    /Waits for slot 1, which no open proposal is prepared for/,
  );
  const advice = slotAdvice(rows);
  assert.deepEqual(
    advice.stuck.map((r) => r.proposal.slice(0, 3)),
    ["aaa", "bbb"],
  );
  assert.equal(advice.options.length, 2);
  assert.match(advice.options[0] ?? "", /revocation/);
  assert.match(advice.options[1] ?? "", /rebuild/);
  assert.deepEqual(slotAdvice(slotsOf([chunk("aaa", 1, 11n)], 10n, NOW)).options, []);
});

test("a new payout on an occupied slot is named before it is created; free numbers are not", () => {
  const open = [chunk("aaa", 1, 11n), chunk("aaa", 2, 12n)];
  const w = slotCollision(open, 10n, 3, NOW);
  assert.deepEqual(
    w?.occupied.map((o) => o.sequence),
    [11n, 12n],
  );
  assert.match(w?.message ?? "", /only one of the two can ever run/);
  assert.equal(slotCollision(open, 12n, 2, NOW), undefined);
  assert.equal(slotCollision([chunk("zzz", 1, 11n, { closed: true })], 10n, 1, NOW), undefined);
  assert.equal(highestOpen(open, 10n, NOW), 12n);
  assert.equal(highestOpen([], 10n, NOW), 10n);
});

test("X11: the way out names a cancelled proposal that still holds the number, with the exact revoke line", () => {
  const cancelled = "c".repeat(64);
  const waiting = "b".repeat(64);
  const rows = slotsOf(
    [
      { ...chunk(cancelled, 1, 11n, { closed: true }), proposal: cancelled },
      { ...chunk(waiting, 1, 12n), proposal: waiting },
    ],
    10n,
    NOW,
  );
  const advice = slotAdvice(rows);
  assert.equal(advice.actions[0]?.command, `carried revoke ${cancelled} --key NAME`);
  assert.match(advice.actions[0]?.why ?? "", /sequence number 11/);
  // Nobody holds the number at all: the way out is to cancel and draft again, with full ids.
  const none = slotAdvice(slotsOf([{ ...chunk(waiting, 1, 13n), proposal: waiting }], 10n, NOW));
  assert.equal(none.actions[0]?.command, `carried cancel ${waiting} --key NAME`);
});
