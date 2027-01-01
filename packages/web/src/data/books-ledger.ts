import { type AssetStatement, assetTitle, plain, type StatementLine } from "@motion-carried/core";
import { short, utcMinute } from "./text.js";

/** A whole number of an asset's smallest unit as decimal text, with the asset's own decimals and no trailing zeros. */
export function decimalText(base: string, decimals: number): string {
  const n = BigInt(base);
  const abs = n < 0n ? -n : n;
  const unit = 10n ** BigInt(decimals);
  const frac = (abs % unit).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${n < 0n ? "-" : ""}${abs / unit}${frac === "" ? "" : `.${frac}`}`;
}

/** One movement as a row of the books' ledger: when, what it was in plain words, in or out, and the total after it. */
export interface BooksLedgerRow {
  readonly id: string;
  readonly when: string;
  readonly what: string;
  /** "in" when the treasury received, "out" when it paid or lost. */
  readonly way: "in" | "out";
  /** The amount without a sign, as decimal text. */
  readonly amount: string;
  /** The total of this asset after the movement. */
  readonly total: string;
}

export interface BooksLedgerAsset {
  readonly title: string;
  readonly unit: string;
  readonly rows: readonly BooksLedgerRow[];
  /** How many movements there are in all: the rows are the latest of them. */
  readonly count: number;
  /** False when the opening is unknown: the running figure is then only what the movements read add up to. */
  readonly totalIsBalance: boolean;
  /** The proof in words: what the books and Stellar's record say to each other. */
  readonly proof: string;
  /** True only when the books and the record agree. */
  readonly agrees: boolean;
}

/** What the most recent rows show. */
export const LEDGER_ROWS = 15;

/** What a movement was, in plain words. The other side is shortened as the rest of the app shortens it. */
export function whatItWas(m: {
  readonly kind: string;
  readonly delta: string;
  readonly counterparty?: string | undefined;
  readonly folded?: number | undefined;
}): string {
  const incoming = BigInt(m.delta) >= 0n;
  const other = m.counterparty ? plain(short(m.counterparty)) : undefined;
  if (m.folded !== undefined && m.folded > 1 && incoming)
    return `${m.folded} small incoming transfers${other ? ` from ${other}` : ""}, added together`;
  switch (m.kind) {
    case "transfer":
      return incoming
        ? `Received${other ? ` from ${other}` : ""}`
        : `Sent${other ? ` to ${other}` : ""}`;
    case "mint":
      return "Issued to the treasury";
    case "burn":
      return "Taken out of circulation";
    case "clawback":
      return "Taken back by the issuer";
    case "fee":
      return "Network fee";
    case "account-created":
      return incoming ? "Account created with this amount" : "Account closed";
    case "trade":
      return incoming ? "Received in a trade" : "Paid in a trade";
    case "pool":
      return incoming ? "Returned by a liquidity pool" : "Put into a liquidity pool";
    default:
      return incoming ? "Received" : "Paid out";
  }
}

const unsigned = (delta: string, decimals: number): string =>
  decimalText(BigInt(delta) < 0n ? (-BigInt(delta)).toString() : delta, decimals);

export function ledgerRow(l: StatementLine, decimals: number): BooksLedgerRow {
  const m = l.movement;
  return {
    id: m.id,
    when: utcMinute(m.closedAt),
    what: whatItWas(m),
    way: BigInt(m.delta) >= 0n ? "in" : "out",
    amount: unsigned(m.delta, decimals),
    total: decimalText(l.balanceAfter, decimals),
  };
}

/** The proof of one asset as a sentence a team can read, with the difference when there is one. */
export function proofInWords(a: AssetStatement): string {
  const { proof, meta } = a;
  const unit = plain(meta.code);
  if (proof.status === "holds") return "Our books and Stellar's record agree: difference 0.";
  if (proof.status === "mismatch" && proof.difference !== undefined) {
    const d = decimalText(proof.difference, meta.decimals);
    return `Our books and Stellar's record do not agree: they differ by ${d} ${unit}, which is what the movements fail to explain.`;
  }
  return plain(proof.text);
}

/** The latest movements of every asset, as the ledger shows them, with each asset's proof in words. */
export function booksLedger(
  assets: readonly AssetStatement[],
  openingKnown: boolean,
): BooksLedgerAsset[] {
  return assets.map((a) => ({
    title: plain(assetTitle(a)),
    unit: plain(a.meta.code),
    rows: a.lines.slice(-LEDGER_ROWS).map((l) => ledgerRow(l, a.meta.decimals)),
    count: a.lines.length,
    totalIsBalance: openingKnown,
    proof: proofInWords(a),
    agrees: a.proof.status === "holds",
  }));
}
