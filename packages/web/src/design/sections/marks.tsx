/**
 * The page's hand-drawn signature, used sparingly: an underline under one key word of a heading, a
 * curved arrow with a short handwritten note, and a four-point sparkle beside a mono label. They are
 * inline SVG in the accent colour and the handwriting face already in the repository. Each draws
 * itself as a function of a custom property its section sets (`--ue`, 0 to 1), so it draws
 * backwards when the page is scrolled back, and is simply drawn with no motion.
 */

/** Under a word: two strokes of different weight, slightly off each other, as a pen overdraws. */
export function MarkUnderline() {
  return (
    <svg
      className="mark mark-underline"
      viewBox="0 0 120 16"
      aria-hidden="true"
      focusable="false"
      preserveAspectRatio="none"
    >
      <path
        className="s1"
        pathLength="1"
        d="M3 10.6 C 25 5.2, 47 12.8, 72 7.6 S 108 9.4, 117 4.4"
      />
      <path className="s2" pathLength="1" d="M14 13.6 C 42 10.4, 72 14.2, 103 11" />
    </svg>
  );
}

/** A note in the handwriting face with an arrow that curves from it toward what it is about. */
export function MarkNote({ children, flip = false }: { children: string; flip?: boolean }) {
  return (
    <span className={`mark-note${flip ? " mark-note-flip" : ""}`}>
      <span className="mark-note-text">{children}</span>
      <svg className="mark mark-arrow" viewBox="0 0 90 56" aria-hidden="true" focusable="false">
        <path className="s1" pathLength="1" d="M6 8 C 40 2, 78 14, 76 44" />
        <path className="s2" pathLength="1" d="M66 36 L 76 46 L 83 32" />
      </svg>
    </span>
  );
}

/** A small four-point star before a mono label. */
export function MarkSparkle() {
  return (
    <svg className="mark mark-sparkle" viewBox="0 0 20 20" aria-hidden="true" focusable="false">
      <path
        pathLength="1"
        d="M10 1 C 10.6 6.4, 13.6 9.4, 19 10 C 13.6 10.6, 10.6 13.6, 10 19 C 9.4 13.6, 6.4 10.6, 1 10 C 6.4 9.4, 9.4 6.4, 10 1 Z"
      />
    </svg>
  );
}
