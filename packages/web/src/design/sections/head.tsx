import type { CSSProperties, ReactNode } from "react";

export interface HeadProps {
  /** The heading's lines; `Key` (marks.tsx) marks a word of it that gets the hand-drawn underline. */
  readonly title: ReactNode;
  readonly text?: ReactNode;
  /**
   * The column (of the twelve) the lead starts in: the start of the right-hand content under the head,
   * so the lead's left edge is the same line as that content's. Seven, the middle, unless said.
   */
  readonly lead?: number;
}

/**
 * The head every section shares: the heading on the left and the lead on the right, the lead's left
 * edge on the right-hand content's, and its first line level with the heading's first line. Both arrive
 * by the sheet's arrival (sheet.tsx: the heading first, the lead a beat after it), and the underline
 * under a key word draws as the heading lands. The section's number and name are on its tab.
 */
export function SectionHead({ title, text, lead }: HeadProps) {
  const style = lead === undefined ? undefined : ({ "--lead": lead } as CSSProperties);
  return (
    <header className="sh" style={style}>
      <h2 className="sh-title" data-rise="0">
        {title}
      </h2>
      {text !== undefined && (
        <p className="sh-text" data-rise="1">
          {text}
        </p>
      )}
    </header>
  );
}
