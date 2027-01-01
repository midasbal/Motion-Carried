import type { ReactNode } from "react";
import { Card } from "./card.js";
import "./stat.css";

/**
 * Stat (stat.css): one real figure in the display face with what it counts and where it comes from,
 * on the kit's card and plate. `StatRow` sets several side by side. A stat is only ever a fact that
 * holds until the code changes, never a count that moves with every round.
 */
export function Stat({
  value,
  unit,
  label,
  source,
  tone = "blue",
}: {
  readonly value: string;
  readonly unit?: string;
  /** What is counted, in plain words. */
  readonly label: string;
  /** Where the figure is from: the file or the page that states it. */
  readonly source?: ReactNode;
  readonly tone?: "blue" | "green" | "amber" | "red";
}) {
  return (
    <Card as="li" className="st" data-tone={tone}>
      <p className="st-figure">
        <span className="st-value">{value}</span>
        {unit !== undefined && <span className="st-unit">{unit}</span>}
      </p>
      <p className="st-label">{label}</p>
      {source !== undefined && <p className="st-source">{source}</p>}
    </Card>
  );
}

export function StatRow({
  label,
  children,
}: {
  /** What the row is, for a screen reader. */
  readonly label: string;
  readonly children: ReactNode;
}) {
  return (
    <ul className="st-row" aria-label={label}>
      {children}
    </ul>
  );
}
