import assert from "node:assert/strict";
import { test } from "node:test";
import { type rpc, xdr } from "@stellar/stellar-sdk";
import {
  checkPayoutFits,
  fetchEnforcedSpends,
  formatUnits,
  headroomFromEvents,
  headroomFromPolicyData,
  SpendingHistoryIncomplete,
} from "./headroom.js";

const history = (entries: [number, bigint][], limit = 100n, period = 1000) => ({
  spending_limit: limit,
  period_ledgers: period,
  cached_total_spent: 0n,
  spending_history: entries.map(([ledger_sequence, amount]) => ({ ledger_sequence, amount })),
});

test("history layout: only spending inside the window counts", () => {
  const h = headroomFromPolicyData(
    history([
      [100, 30n],
      [900, 20n],
      [1500, 10n],
    ]),
    1500,
  );
  // window is ledgers 501 to 1500: the entry at 100 has left, the one at 900 counts
  assert.equal(h.spent, 30n);
  assert.equal(h.remaining, 70n);
  assert.equal(h.source, "policy-history");
  assert.deepEqual(h.releases, [
    { ledger: 1900, amount: 20n },
    { ledger: 2500, amount: 10n },
  ]);
});

test("history layout: an entry leaves the window exactly one period after it was recorded", () => {
  const data = history([[500, 40n]]);
  assert.equal(headroomFromPolicyData(data, 1499).spent, 40n);
  assert.equal(headroomFromPolicyData(data, 1500).spent, 0n);
});

test("bucket layout follows the documented ring (period 100, buckets 5 ledgers wide)", () => {
  // 21 buckets; latest bucket 200 holds 7, bucket 190 holds 3, and bucket 170 (older than the ring) is gone.
  const buckets = Array<bigint>(21).fill(0n);
  buckets[200 % 21] = 7n;
  buckets[190 % 21] = 3n;
  const data = {
    spending_limit: 50n,
    period_ledgers: 100,
    bucket_width: 5,
    latest_bucket: 200,
    buckets,
  };
  const now = headroomFromPolicyData(data, 1002);
  assert.equal(now.spent, 10n);
  assert.equal(now.remaining, 40n);
  assert.equal(now.source, "policy-buckets");
  // A transfer in bucket 190 is released when bucket 211 replaces it: ledger 211 * 5.
  assert.deepEqual(now.releases[0], { ledger: 1055, amount: 3n });
  // Later, the older bucket has been cleared.
  assert.equal(headroomFromPolicyData(data, 1060).spent, 7n);
});

test("an unknown layout is refused rather than guessed", () => {
  assert.throws(
    () => headroomFromPolicyData({ spending_limit: 1n, period_ledgers: 1 }, 5),
    /layout/,
  );
});

test("the events fallback adds up what the policy enforced inside the window", () => {
  const h = headroomFromEvents(
    [
      { ledger: 100, amount: 25n },
      { ledger: 800, amount: 10n },
    ],
    100n,
    1000,
    1050,
  );
  assert.equal(h.spent, 35n);
  assert.equal(h.source, "events");
  assert.equal(headroomFromEvents([{ ledger: 100, amount: 25n }], 100n, 1000, 1100).spent, 0n);
});

test("a payout that fits passes; one that would stop partway says how much fits and when", () => {
  const h = headroomFromPolicyData(history([[900, 60n]]), 1000);
  assert.equal(checkPayoutFits(h, 40n).fits, true);
  const r = checkPayoutFits(h, 70n, { symbol: "XLM" });
  assert.equal(r.fits, false);
  assert.equal(r.fitsNow, 40n);
  assert.equal(r.fitsFromLedger, 1900);
  assert.match(r.message, /only 40 XLM of the 100 XLM limit is free right now/);
  assert.match(r.message, /ledger 1900/);
});

test("a payout above the whole limit can never fit", () => {
  const h = headroomFromPolicyData(history([]), 1000);
  const r = checkPayoutFits(h, 101n);
  assert.equal(r.fits, false);
  assert.equal(r.fitsFromLedger, null);
  assert.match(r.message, /more than the whole limit/);
});

test("amounts are shown in whole units when the token's decimals are known", () => {
  assert.equal(formatUnits(1_500_000_000n, { symbol: "XLM", decimals: 7 }), "150 XLM");
  assert.equal(formatUnits(1_234_567n, { symbol: "XLM", decimals: 7 }), "0.1234567 XLM");
  assert.equal(formatUnits(5n), "5 base units");
});

/** A node that answers getEvents with canned pages, enough to exercise the paging rules. */
const nodeWith = (
  page: (n: number) => { events: unknown[]; cursor: string; oldestLedger: number },
) => {
  let n = 0;
  return { getEvents: async () => page(n++) } as unknown as rpc.Server;
};
const query = { policy: "C", account: "A", ruleId: 1, startLedger: 1000 };

test("an incomplete spending history is an error, never a partial total", async () => {
  const other = {
    ledger: 1,
    topic: [xdr.ScVal.scvSymbol("x"), xdr.ScVal.scvSymbol("y")],
    value: xdr.ScVal.scvMap([]),
  };
  const full = Array.from({ length: 200 }, () => other);
  // Always a full page: the read gives up after its page limit instead of returning what it has.
  const endless = nodeWith(() => ({ events: full, cursor: "c", oldestLedger: 1 }));
  await assert.rejects(
    fetchEnforcedSpends(endless, query),
    (e: unknown) => e instanceof SpendingHistoryIncomplete && e.reason === "pages",
  );
  // The node no longer holds events that old.
  const trimmed = nodeWith(() => ({ events: [], cursor: "c", oldestLedger: 5000 }));
  await assert.rejects(
    fetchEnforcedSpends(trimmed, query),
    (e: unknown) => e instanceof SpendingHistoryIncomplete && e.reason === "retention",
  );
  // A complete, empty history is a real answer.
  const empty = nodeWith(() => ({ events: [], cursor: "c", oldestLedger: 1 }));
  assert.deepEqual(await fetchEnforcedSpends(empty, query), []);
});
