import type { CSSProperties } from "react";
import type { CardRecord } from "../../data/first-minute.js";

/** A long hex value kept to its two ends, which is how the rest of the app shows ids. */
export const short = (hex: string): string =>
  hex.length > 20 ? `${hex.slice(0, 8)}...${hex.slice(-6)}` : hex;

type Mark = "ok" | "open";

interface Row {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  /** The whole value when `value` shows only its ends. */
  readonly full?: string;
  /** "ok" gets a check mark; "open" a plain dash, for what was not or could not be confirmed. */
  readonly mark: Mark;
}

/** The rows of a verification record, from what the recompute really produced. Nothing here is assumed. */
export function rowsOf(record: CardRecord): readonly Row[] {
  const chunks = record.digests.length;
  const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
  const rows: Row[] = [
    {
      id: "proposal-id",
      label: "Proposal id, recomputed",
      value: short(record.proposalId),
      full: record.proposalId,
      mark: "ok",
    },
    {
      id: "digest",
      label: chunks === 1 ? "Digest each signer approved" : "Digests each signer approved",
      value: chunks === 1 ? short(record.digests[0] ?? "") : plural(chunks, "digest", "digests"),
      ...(chunks === 1 ? { full: record.digests[0] ?? "" } : {}),
      mark: "ok",
    },
    {
      id: "signatures",
      label: "Approval signatures, recomputed",
      value: plural(record.signatures, "signature", "signatures"),
      mark: "ok",
    },
    {
      id: "independent",
      label: "Independent check, a second implementation",
      value: `${record.checks} of ${record.checks} agree`,
      mark: "ok",
    },
  ];
  if (record.chain.kind === "on-chain") {
    rows.push({
      id: "chain",
      label: "On the chain",
      value: `ledger ${record.chain.ledgers.join(", ")}`,
      mark: "ok",
    });
  } else if (record.chain.kind === "not-run") {
    rows.push({
      id: "chain",
      label: "On the chain",
      value: "not run yet, nothing to compare",
      mark: "open",
    });
  } else {
    rows.push({ id: "chain", label: "On the chain", value: "not read", mark: "open" });
  }
  return rows;
}

function MarkIcon({ mark }: { mark: Mark }) {
  return (
    <svg className={`mark mark-${mark}`} viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      {mark === "ok" ? (
        <path d="M4 10.5 8.3 14.6 16 5.4" pathLength="24" />
      ) : (
        <path d="M5 10h10" pathLength="24" />
      )}
    </svg>
  );
}

/**
 * The checks of a card whose payout was recomputed, one row each: what was checked, the value it
 * came to, and a mark that is drawn in turn as the film reaches the card (the `--rp` property the
 * engine sets on the card, 0 to 1; with no film it is 1 and every mark is drawn). The marks of a
 * check that did not confirm are open dashes in the warning colour, never ticks.
 */
export function RecordRows({ record, closed }: { record: CardRecord; closed: boolean }) {
  const rows = rowsOf(record);
  return (
    <>
      <ol className="record-rows">
        {rows.map((r, i) => (
          <li
            key={r.id}
            className="record-row"
            data-check={r.id}
            data-mark={r.mark}
            style={{ "--i": i, "--n": rows.length } as CSSProperties}
          >
            <span className="k">{r.label}</span>
            <code className="v" title={r.full}>
              {r.value}
            </code>
            <MarkIcon mark={r.mark} />
          </li>
        ))}
      </ol>
      {closed && (
        <p className="record-stamp" aria-hidden="true">
          <span>Recomputed here</span>
        </p>
      )}
    </>
  );
}
