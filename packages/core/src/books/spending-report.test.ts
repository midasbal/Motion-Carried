import assert from "node:assert/strict";
import { test } from "node:test";
import {
  periodOf,
  renderSpendingReport,
  reportDate,
  spendingCsv,
  spendingReport,
} from "./spending-report.js";
import type { Statement } from "./statement.js";

const at = (date: string): number => Date.parse(`${date}T12:00:00Z`) / 1000;
const line = (date: string, delta: string, kind: string, counterparty?: string) => ({
  movement: { closedAt: at(date), delta, kind, ...(counterparty ? { counterparty } : {}) },
});

const statement = (proven: boolean): Statement =>
  ({
    treasury: "GTREASURY",
    network: "testnet",
    proven,
    coverage: { fromLedger: 1, throughLedger: 9 },
    opening: { kind: "creation" },
    assets: [
      {
        asset: "native",
        meta: { decimals: 7, code: "XLM" },
        proof: { status: proven ? "holds" : "mismatch", text: "does not add up" },
        lines: [
          line("2026-11-30", "-10000000", "transfer", "GANA"),
          line("2026-12-01", "-20000000", "transfer", "GANA"),
          line("2026-12-02", "-5000000", "transfer", "GANA"),
          line("2026-12-02", "-100", "fee"),
          line("2026-12-03", "-30000000", "trade"),
          line("2026-12-04", "900000000", "transfer", "GANA"),
        ],
      },
    ],
  }) as unknown as Statement;

test("the report sums what left by payee and period, apart from fees and other movements", () => {
  const r = spendingReport(statement(true), { names: { GANA: "=Ana" } });
  assert.deepEqual(
    r.rows.map((x) => [x.period, x.kind, x.payee, x.count, x.amount]),
    [
      ["2026-11", "paid", "GANA", 1, "1"],
      ["2026-12", "paid", "GANA", 2, "2.5"],
      ["2026-12", "fees", undefined, 1, "0.00001"],
      ["2026-12", "other", "trade", 1, "3"],
    ],
  );
  assert.match(renderSpendingReport(r), /PROVEN/);
  assert.match(spendingCsv(r), /,paid,GANA,'=Ana,,2,2\.5,holds,yes\n/);
});

test("an unproved statement says so, and dates and periods are read in UTC", () => {
  const r = spendingReport(statement(false), { by: "quarter", since: "2026-12-02" });
  assert.match(renderSpendingReport(r), /NOT PROVEN/);
  assert.deepEqual(
    r.rows.map((x) => x.period),
    ["2026-Q4", "2026-Q4", "2026-Q4"],
  );
  assert.equal(periodOf(at("2027-01-01"), "year"), "2027");
  assert.throws(() => reportDate("2026-02-30"), /YYYY-MM-DD/);
});

test("payments to different muxed ids of one account are separate payee lines", () => {
  const paid = (date: string, muxedId: string) => ({
    movement: {
      closedAt: at(date),
      delta: "-10000000",
      kind: "transfer",
      counterparty: "GANA",
      muxedId,
    },
  });
  const st = statement(true);
  (st.assets[0] as unknown as { lines: unknown[] }).lines = [
    paid("2026-12-01", "7"),
    paid("2026-12-02", "9"),
    paid("2026-12-03", "7"),
  ];
  const r = spendingReport(st);
  assert.deepEqual(
    r.rows.map((x) => [x.payee, x.muxedId, x.count]),
    [
      ["GANA", "7", 2],
      ["GANA", "9", 1],
    ],
  );
});
