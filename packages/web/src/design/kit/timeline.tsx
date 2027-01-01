import type { ReactNode } from "react";
import "./timeline.css";

/**
 * Timeline (timeline.css): what happened to one thing, in order: a proposal's steps, a creation's
 * transactions. Each entry has its time, what happened in plain words, and optionally a note and a
 * link; a tone marks one that ended well or badly. The newest may come first or last, as the page
 * says in its caption.
 */

export interface TimelineItem {
  readonly id: string;
  readonly at: ReactNode;
  readonly title: ReactNode;
  readonly note?: ReactNode;
  readonly tone?: "success" | "warning" | "error";
}

export function Timeline({
  items,
  label,
  testId,
}: {
  readonly items: readonly TimelineItem[];
  readonly label: string;
  readonly testId?: string;
}) {
  return (
    <ol className="tl" aria-label={label} data-testid={testId}>
      {items.map((i) => (
        <li key={i.id} className="tl-item" data-tone={i.tone}>
          <i className="tl-dot" aria-hidden="true" />
          <p className="tl-at">{i.at}</p>
          <p className="tl-title">{i.title}</p>
          {i.note !== undefined && <div className="tl-note">{i.note}</div>}
        </li>
      ))}
    </ol>
  );
}
