import type { ReactNode } from "react";
import "./callout.css";

/**
 * Callout (callout.css): a note in the margin of a page of the docs, in the ledger's own hand: a
 * dashed edge and a short handwritten label, in the note colour for something to know, amber for a
 * limit, red for something that never happens. It says one thing; the page's facts stay in the text.
 */
export type CalloutTone = "note" | "limit" | "never";

const LABELS: Record<CalloutTone, string> = {
  note: "Good to know",
  limit: "A limit",
  never: "Never",
};

export function Callout({
  tone = "note",
  label,
  children,
}: {
  readonly tone?: CalloutTone;
  /** Replaces the tone's default label. */
  readonly label?: string;
  readonly children: ReactNode;
}) {
  return (
    <aside className="co" data-tone={tone}>
      <p className="co-label">{label ?? LABELS[tone]}</p>
      <div className="co-text">{children}</div>
    </aside>
  );
}
