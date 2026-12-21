import { plain } from "../text.js";
import { csvField } from "./csv.js";
import { amountText, assetTitle, type ProofStatus, type Statement } from "./statement.js";

/**
 * What a treasury paid, by payee and by period, from a statement and nothing else, so it says no
 * more than the books prove. Only money that left for someone is "paid"; network fees and other
 * ways a balance goes down (trades, pools, clawbacks) are their own lines. Periods are UTC.
 */

export type ReportPeriod = "month" | "quarter" | "year";
export const REPORT_PERIODS: readonly ReportPeriod[] = ["month", "quarter", "year"];

export type SpendingKind = "paid" | "fees" | "other";

export interface SpendingRow {
  readonly period: string;
  readonly asset: string;
  readonly kind: SpendingKind;
  /** The address paid; for other lines the kind of movement; absent for fees. */
  readonly payee?: string;
  /** A name from the reader's own payee book, never from a pool. */
  readonly name?: string;
  readonly muxedId?: string;
  readonly count: number;
  /** In the asset's own units, as text. */
  readonly amount: string;
  readonly proof: ProofStatus;
}

export interface SpendingReport {
  readonly treasury: string;
  readonly network: string;
  readonly by: ReportPeriod;
  readonly since?: string;
  readonly until?: string;
  /** True only when every asset's books are proved against the chain. */
  readonly proven: boolean;
  readonly coverage: { readonly fromLedger: number; readonly throughLedger: number };
  readonly openingIsCheckpoint: boolean;
  readonly assets: readonly {
    readonly asset: string;
    readonly title: string;
    readonly proof: ProofStatus;
    readonly proofText: string;
  }[];
  readonly rows: readonly SpendingRow[];
}

export interface SpendingOptions {
  readonly by?: ReportPeriod;
  /** Inclusive UTC dates, YYYY-MM-DD. */
  readonly since?: string;
  readonly until?: string;
  readonly names?: Readonly<Record<string, string>>;
}

const day = (seconds: number): string => new Date(seconds * 1000).toISOString().slice(0, 10);

export function periodOf(seconds: number, by: ReportPeriod): string {
  const date = day(seconds);
  if (by === "year") return date.slice(0, 4);
  if (by === "month") return date.slice(0, 7);
  return `${date.slice(0, 4)}-Q${Math.floor((Number(date.slice(5, 7)) - 1) / 3) + 1}`;
}

/** A date option as the report compares it, or a refusal in words. */
export function reportDate(text: string): string {
  const at = Date.parse(`${text}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(at) || day(at / 1000) !== text) {
    throw new Error(`"${text}" is not a date: write it as YYYY-MM-DD.`);
  }
  return text;
}

interface Sum {
  readonly row: Omit<SpendingRow, "count" | "amount">;
  readonly decimals: number;
  count: number;
  units: bigint;
}

const KINDS: Record<SpendingKind, number> = { paid: 0, fees: 1, other: 2 };

export function spendingReport(st: Statement, options: SpendingOptions = {}): SpendingReport {
  const by = options.by ?? "month";
  const sums = new Map<string, Sum>();
  for (const a of st.assets) {
    for (const { movement: m } of a.lines) {
      const delta = BigInt(m.delta);
      if (delta >= 0n) continue;
      const date = day(m.closedAt);
      if (options.since !== undefined && date < options.since) continue;
      if (options.until !== undefined && date > options.until) continue;
      const paid =
        m.counterparty !== undefined &&
        (m.kind === "transfer" || m.kind === "account-created" || m.kind === "burn");
      const kind: SpendingKind = m.kind === "fee" ? "fees" : paid ? "paid" : "other";
      const payee = kind === "paid" ? m.counterparty : kind === "other" ? m.kind : undefined;
      const muxedId = kind === "paid" ? m.muxedId : undefined;
      const period = periodOf(m.closedAt, by);
      const key = JSON.stringify([period, a.asset, kind, payee, muxedId]);
      let sum = sums.get(key);
      if (!sum) {
        const name = kind === "paid" && payee ? options.names?.[payee] : undefined;
        sum = {
          row: {
            period,
            asset: a.asset,
            kind,
            ...(payee !== undefined ? { payee } : {}),
            ...(name !== undefined ? { name: plain(name) } : {}),
            ...(muxedId !== undefined ? { muxedId } : {}),
            proof: a.proof.status,
          },
          decimals: a.meta.decimals,
          count: 0,
          units: 0n,
        };
        sums.set(key, sum);
      }
      sum.count += 1;
      sum.units -= delta;
    }
  }
  const rows = [...sums.values()]
    .sort(
      (x, y) =>
        x.row.period.localeCompare(y.row.period) ||
        x.row.asset.localeCompare(y.row.asset) ||
        KINDS[x.row.kind] - KINDS[y.row.kind] ||
        (x.units === y.units ? 0 : x.units > y.units ? -1 : 1),
    )
    .map((s) => ({ ...s.row, count: s.count, amount: amountText(s.units.toString(), s.decimals) }));
  return {
    treasury: st.treasury,
    network: st.network,
    by,
    ...(options.since !== undefined ? { since: options.since } : {}),
    ...(options.until !== undefined ? { until: options.until } : {}),
    proven: st.proven,
    coverage: {
      fromLedger: st.coverage.fromLedger,
      throughLedger: st.coverage.throughLedger,
    },
    openingIsCheckpoint: st.opening.kind === "stated",
    assets: st.assets.map((a) => ({
      asset: a.asset,
      title: plain(assetTitle(a)),
      proof: a.proof.status,
      proofText: plain(a.proof.text),
    })),
    rows,
  };
}

export function renderSpendingReport(r: SpendingReport): string {
  const range =
    r.since || r.until ? ` from ${r.since ?? "the start"} to ${r.until ?? "today"}` : "";
  const lines = [
    `Spending of ${r.treasury} (${r.network}) by ${r.by}, UTC${range}`,
    r.proven
      ? "PROVEN: the books behind this report add up to the balances the chain reports."
      : "NOT PROVEN: at least one asset below does not add up or could not be checked; read its figures as unconfirmed.",
    `It covers ledgers ${r.coverage.fromLedger} to ${r.coverage.throughLedger}${r.openingIsCheckpoint ? ", opening at a stated checkpoint: nothing before it is included" : ""}.`,
  ];
  if (r.rows.length === 0) lines.push("", "Nothing left the treasury in what this covers.");
  const title = new Map(r.assets.map((a) => [a.asset, a]));
  let heading = "";
  for (const row of r.rows) {
    const asset = title.get(row.asset);
    const next = `${row.period}  ${asset?.title ?? row.asset}  [proof: ${row.proof}]`;
    if (next !== heading) lines.push("", next);
    heading = next;
    const times = `${row.count} ${row.count === 1 ? "time" : "times"}`;
    const who =
      row.kind === "fees"
        ? "network fees"
        : row.kind === "other"
          ? `not a payment: ${row.payee}`
          : `${row.name ? `${row.name}  ` : ""}${row.payee}${row.muxedId ? ` (id ${row.muxedId})` : ""}`;
    lines.push(`  ${row.amount}  ${who}  (${times})`);
  }
  for (const a of r.assets) {
    if (a.proof !== "holds") lines.push("", `${a.title}: ${a.proofText}`);
  }
  return plain(lines.join("\n"), { keep: "\n" });
}

export const SPENDING_COLUMNS = [
  "period",
  "asset",
  "kind",
  "payee",
  "payee_name",
  "muxed_id",
  "count",
  "amount",
  "proof",
  "books_proven",
] as const;

export function spendingCsv(r: SpendingReport): string {
  const rows = r.rows.map((row) =>
    [
      row.period,
      row.asset,
      row.kind,
      row.payee,
      row.name,
      row.muxedId,
      row.count,
      row.amount,
      row.proof,
      r.proven ? "yes" : "no",
    ]
      .map(csvField)
      .join(","),
  );
  return `${[SPENDING_COLUMNS.join(","), ...rows].join("\n")}\n`;
}
