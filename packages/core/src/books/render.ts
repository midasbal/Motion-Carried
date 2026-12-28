import { short } from "../format.js";
import { plain } from "../text.js";
import {
  AUDIT_LIMITS,
  type AuditPack,
  type AuditVerification,
  verificationSummary,
} from "./audit.js";
import {
  amountText,
  approverLabel,
  assetTitle,
  coveredFrom,
  gapText,
  type Statement,
  type StatementLine,
} from "./statement.js";

/** Text from a proposal, the pool or the chain: one line, no control characters. */
const t = (s: string | undefined | null): string => plain(s ?? "");

/** An abbreviation, for a listing only: nothing in a statement is confirmed or signed on it. */
const when = (t: number): string =>
  `${new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;

function lineText(l: StatementLine, decimals: number, unknownOpening = false): string {
  const m = l.movement;
  const d = BigInt(m.delta);
  const sign = d >= 0n ? "+" : "";
  const who = m.counterparty ? ` ${d >= 0n ? "from" : "to"} ${t(short(m.counterparty))}` : "";
  const parts = [
    `${when(m.closedAt)}  ledger ${m.ledger}  tx ${m.txHash.slice(0, 8)}  ${m.kind.padEnd(8)} ${sign}${amountText(m.delta, decimals)}${who}${l.dust ? (m.folded !== undefined && m.folded > 1 ? `  [dust, ${m.folded} transfers folded]` : "  [dust]") : m.bulk ? `  [${m.folded} incoming transfers folded]` : ""}`,
    // Without an opening the running figure is only what the movements read add up to, never a balance.
    `${unknownOpening ? "read so far" : "balance"} ${amountText(l.balanceAfter, decimals)}`,
  ];
  const extra: string[] = [];
  if (l.proposal) {
    extra.push(
      `proposal ${l.proposal.number === undefined ? "" : `#${l.proposal.number} `}(${l.proposal.id.slice(0, 8)})`,
    );
  }
  if (l.approvers && l.approvers.length > 0) {
    extra.push(
      `approved by ${l.approvers.map((a) => `${t(approverLabel(a))}${a.weight === undefined ? "" : ` (weight ${a.weight})`}`).join(", ")}`,
    );
  }
  if (l.approversNote) extra.push(t(l.approversNote));
  return `    ${parts.join("   ")}${extra.length > 0 ? `\n      ${extra.join("; ")}` : ""}`;
}

/**
 * What a proved statement adds when its opening is the pool's word: the creation can no longer be
 * read from the network, so that one fact is not checked here and everything after it is.
 */
export const POOL_OPENING_SAID =
  "The opening, zero at the treasury's creation, is the pool's word: the network no longer shows the creation transaction (a public RPC keeps about seven days), so that one fact cannot be checked here. Every movement after it is summed here against the chain's balance.";

/** The statement in words: what is proved first, then each asset, then what the reader must know. */
export function renderStatement(st: Statement, lines: number | "all"): string {
  const out: string[] = [];
  out.push(
    `Books for ${t(st.treasury)} (${t(st.network)}, ${st.kind === "smart" ? "smart account" : "classic account"})`,
    `Coverage: ledgers ${coveredFrom(st.coverage)} to ${st.coverage.throughLedger}. Opening: ${
      st.opening.kind === "stated"
        ? `a stated checkpoint at ledger ${st.opening.ledger}; nothing before it is proved`
        : st.opening.kind === "unknown"
          ? "not known, so nothing can be proved without a checkpoint"
          : st.opening.fromPool
            ? "zero, at its creation (stated by the pool: the creation transaction is no longer on the RPC, so it could not be read again here)"
            : "zero, at its creation (shown from the creation itself)"
    }.`,
    st.proven
      ? `PROVEN: for every asset listed, the opening balance plus every movement equals the balance the chain reports, at the same ledger${st.assets.some((a) => a.proof.status === "issuer") ? ", except an asset this account issues: it holds none of it, so there is no balance to compare" : ""}. A token the treasury holds that never moved is not listed.${
          st.opening.kind === "creation" && st.opening.fromPool ? ` ${POOL_OPENING_SAID}` : ""
        }`
      : "NOT PROVEN: see the assets below for exactly what does not add up or could not be checked.",
    "",
  );
  for (const a of st.assets) {
    const d = a.meta.decimals;
    const unknown = st.opening.kind === "unknown";
    out.push(
      t(assetTitle(a)),
      unknown
        ? `  opening unknown   received ${amountText(a.totals.received, d)}   sent ${amountText(a.totals.sent, d)}   fees ${amountText(a.totals.fees, d)}   closing unknown (the movements read add up to ${amountText(a.closing, d)})`
        : `  opening ${amountText(a.opening, d)}   received ${amountText(a.totals.received, d)}   sent ${amountText(a.totals.sent, d)}   fees ${amountText(a.totals.fees, d)}   closing ${amountText(a.closing, d)}`,
      `  proof ${a.proof.status.toUpperCase()}: ${t(a.proof.text)}`,
    );
    if (a.dust.count > 0) {
      out.push(
        `  dust: ${a.dust.count} incoming transfer${a.dust.count === 1 ? "" : "s"} of at most ${amountText(a.dust.threshold, d)}, ${amountText(a.dust.total, d)} in all (counted in every sum above), from ${a.dust.senders.length} sender${a.dust.senders.length === 1 ? "" : "s"}: ${a.dust.senders
          .slice(0, 5)
          .map((s) => `${t(short(s.address))} x${s.count}`)
          .join(", ")}${a.dust.senders.length > 5 ? ", ..." : ""}`,
      );
    }
    const shown = lines === "all" ? a.lines : a.lines.slice(-lines);
    if (shown.length < a.lines.length) {
      out.push(
        `  the last ${shown.length} of ${a.lines.length} movements (all of them with --all or in the CSV):`,
      );
    } else if (shown.length > 0) {
      out.push("  movements:");
    }
    for (const l of shown) out.push(lineText(l, d, unknown));
    out.push("");
  }
  if (st.coverage.gaps.length > 0) {
    out.push("Not covered:", ...st.coverage.gaps.map((g) => `  ${t(gapText(g))}`), "");
  }
  // A gap is told once, in the not-covered lines, and a note is told once however often it was made.
  const notes = [...new Set(st.notes.filter((n) => !n.startsWith("Not covered: ")))];
  if (notes.length > 0) out.push("Notes:", ...notes.map((n) => `  ${t(n)}`));
  return `${out.join("\n")}\n`;
}

const MARK = {
  holds: "HOLDS      ",
  failed: "FAILED     ",
  "cannot-check": "CANNOT CHECK",
} as const;

/**
 * An audit pack's re-check in words: each check as holds, failed or cannot-check with its reason,
 * the verdict, and what no pack can establish. A check's text carries the pack's own words and
 * the chain's, so it goes through plain().
 */
export function renderAuditVerification(pack: AuditPack, result: AuditVerification): string {
  return [
    `Audit pack for ${t(pack.statement.treasury)} (${t(pack.statement.network)}), made ${new Date(pack.createdAt * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`,
    "",
    ...result.checks.map((c) => `${MARK[c.status]} ${t(c.text)}`),
    "",
    verificationSummary(result),
    "",
    "What no pack can establish:",
    ...AUDIT_LIMITS.map((l) => `  ${l}`),
  ].join("\n");
}
