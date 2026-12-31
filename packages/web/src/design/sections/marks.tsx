/**
 * The page's one hand-drawn mark below the film: an underline under a key word of a heading, used at
 * most twice on the whole page. It is inline SVG in the accent colour. It draws itself as a function
 * of a custom property its section sets (`--ue`, 0 to 1), so it draws backwards when the page is
 * scrolled back, and is simply drawn with no motion.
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
