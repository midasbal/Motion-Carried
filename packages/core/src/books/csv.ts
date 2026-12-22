import { amountText, approverLabel, type Statement } from "./statement.js";

/** The columns of a statement export, in this order, always. */
export const CSV_COLUMNS = [
  "date_utc",
  "ledger",
  "transaction",
  "asset",
  "kind",
  "received",
  "sent",
  "balance_after",
  "counterparty",
  "muxed_id",
  "dust",
  "proposal_number",
  "proposal_id",
  "approvers",
  "approvers_raw",
  "note",
] as const;

/**
 * Make a cell safe to open in a spreadsheet. A cell that begins with =, +, - or @, or with a tab or
 * a carriage return, would be run as a formula by Excel, Sheets and LibreOffice, so it is turned
 * into plain text by a leading apostrophe. Applied to every cell, numbers included: the amount
 * columns are never negative, so nothing real begins with a sign (a balance below zero, which only
 * an issuing account can have, is shown as text).
 */
export function inertCell(value: string): string {
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

/** One CSV field: inert first, then quoted when it holds a comma, quote or line break. */
export function csvField(value: string | number | undefined): string {
  const text = inertCell(value === undefined ? "" : String(value));
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const isoOf = (seconds: number): string =>
  seconds > 0 ? new Date(seconds * 1000).toISOString().replace(".000Z", "Z") : "";

/** A statement as CSV: one row per movement of every asset, oldest first within each asset. */
export function statementCsv(st: Statement): string {
  const rows: string[] = [CSV_COLUMNS.join(",")];
  for (const a of st.assets) {
    for (const line of a.lines) {
      const m = line.movement;
      const delta = BigInt(m.delta);
      const approvers = (line.approvers ?? []).map(approverLabel).join("; ");
      const approversRaw = (line.approvers ?? []).map((x) => x.signer).join(" ");
      const cells: (string | number | undefined)[] = [
        isoOf(m.closedAt),
        m.ledger,
        m.txHash,
        a.asset,
        m.kind,
        delta > 0n ? amountText(delta.toString(), a.meta.decimals) : "",
        delta < 0n ? amountText((-delta).toString(), a.meta.decimals) : "",
        amountText(line.balanceAfter, a.meta.decimals),
        m.counterparty,
        m.muxedId,
        line.dust ? "yes" : "",
        line.proposal?.number,
        line.proposal?.id,
        approvers,
        approversRaw,
        line.approversNote,
      ];
      rows.push(cells.map(csvField).join(","));
    }
  }
  return `${rows.join("\n")}\n`;
}
