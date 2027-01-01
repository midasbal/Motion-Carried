import type { ReactNode } from "react";
import "./ledger.css";

/**
 * Ledger (ledger.css): rows of the same kind, as a real table: movements, proposals, events,
 * standing orders. A caption says what the rows are; columns may be set to the end (amounts). On a
 * phone each row becomes a block with each value under its column's name, so nothing scrolls
 * sideways. An empty ledger shows its `empty` part in place of the rows.
 */

export interface LedgerColumn {
  readonly key: string;
  readonly label: string;
  readonly end?: boolean;
}

export function Ledger({
  caption,
  columns,
  rows,
  empty,
  foot,
  footTone,
  testId,
}: {
  /** A line under the rows, in words: what the rows add up to, or what is proved about them. */
  readonly foot?: ReactNode;
  /** "good" when the line says all is well, "bad" when it says something differs. */
  readonly footTone?: "good" | "bad";
  readonly caption: ReactNode;
  readonly columns: readonly LedgerColumn[];
  readonly rows: readonly {
    readonly id: string;
    readonly cells: Readonly<Record<string, ReactNode>>;
  }[];
  readonly empty?: ReactNode;
  readonly testId?: string;
}) {
  if (rows.length === 0 && empty !== undefined)
    return (
      <div className="lg-empty" data-testid={testId}>
        {empty}
      </div>
    );
  return (
    <div className="lg" data-testid={testId}>
      <table className="lg-table">
        <caption className="lg-caption">{caption}</caption>
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key} scope="col" data-end={c.end ? "" : undefined}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              {columns.map((c) => (
                <td key={c.key} data-label={c.label} data-end={c.end ? "" : undefined}>
                  {r.cells[c.key]}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {foot !== undefined && (
        <p className="lg-foot" data-tone={footTone}>
          {foot}
        </p>
      )}
    </div>
  );
}
