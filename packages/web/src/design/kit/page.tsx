import type { ReactNode } from "react";
import "./page.css";

/**
 * Page (page.css): the frame every app page is built in. The landing's container on the header's
 * edges, its twelve columns and gutters, and one vertical rhythm. `PageHead` says what the page is:
 * a small label, the title, one plain line on what the page is for, and its status. The main column
 * takes eight columns beside an optional side column of four, or all twelve alone; under 60rem the
 * side column follows the main one. `PageSection` is one titled part of the main column.
 */

export type PageTone = "neutral" | "info" | "success" | "warning" | "error";

export function Page({
  head,
  side,
  state,
  testId,
  bare = false,
  children,
}: {
  readonly head: ReactNode;
  readonly side?: ReactNode;
  /** The page's own state for tests and styles: loading, ready, failed and so on. */
  readonly state?: string;
  readonly testId?: string;
  /**
   * True for a page made only of kit parts (the kit page). Any other page gets the frame's own look
   * for the plain controls and text inside it (`pg-app` in page.css): fields, buttons, lists and
   * screens take the kit's type and the 44 px tap height without each page restyling them.
   */
  readonly bare?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <main className={bare ? "pg" : "pg pg-app"} data-state={state} data-testid={testId}>
      <div className="pg-grid" data-side={side === undefined ? undefined : ""}>
        {head}
        <div className="pg-main">{children}</div>
        {side !== undefined && <aside className="pg-side">{side}</aside>}
      </div>
    </main>
  );
}

export function PageHead({
  label,
  title,
  lead,
  status,
  tone = "neutral",
  actions,
  back,
}: {
  /** The way back to the treasury this page belongs to (a BackLink), above the label. */
  readonly back?: ReactNode;
  /** What kind of page this is, in a word or two: "Treasury", "Payout". */
  readonly label?: ReactNode;
  readonly title: ReactNode;
  /** One plain line on what the page is for. */
  readonly lead: ReactNode;
  /** The page's status in a few words: "Waiting for 1 more approval", "Read only example". */
  readonly status?: ReactNode;
  readonly tone?: PageTone;
  readonly actions?: ReactNode;
}) {
  return (
    <header className="pg-head">
      <div className="pg-titles">
        {back}
        {label !== undefined && <p className="pg-label">{label}</p>}
        <h1 className="pg-title">{title}</h1>
        <p className="pg-lead">{lead}</p>
      </div>
      {(status !== undefined || actions !== undefined) && (
        <div className="pg-aside">
          {status !== undefined && (
            <p className="pg-status" data-tone={tone}>
              <i className="pg-dot" aria-hidden="true" />
              {status}
            </p>
          )}
          {actions !== undefined && <div className="pg-actions">{actions}</div>}
        </div>
      )}
    </header>
  );
}

export function PageSection({
  title,
  lead,
  id,
  testId,
  children,
}: {
  readonly title: ReactNode;
  readonly lead?: ReactNode;
  readonly id?: string;
  readonly testId?: string;
  readonly children: ReactNode;
}) {
  return (
    <section className="pg-sec" id={id} data-testid={testId} aria-labelledby={id && `${id}-title`}>
      <div className="pg-sec-head">
        <h2 className="pg-sec-title" id={id && `${id}-title`}>
          {title}
        </h2>
        {lead !== undefined && <p className="pg-sec-lead">{lead}</p>}
      </div>
      {children}
    </section>
  );
}
