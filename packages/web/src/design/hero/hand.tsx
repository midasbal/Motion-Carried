/**
 * The site's hand-drawn signature, in inline SVG: an underline that draws itself under a key word,
 * and a small arrow curving toward a button with a short note beside it. They are drawn in the
 * accent colour with two strokes of different weight, slightly off each other, as a pen overdraws.
 * All motion is a CSS stroke-dash animation in hero.css; with reduced motion they are simply drawn.
 */

/** Under a word of a headline. Sized by the word: the box is the word's width and a little of its height. */
export function HandUnderline() {
  return (
    <svg
      className="hand hand-underline"
      viewBox="0 0 120 16"
      aria-hidden="true"
      focusable="false"
      preserveAspectRatio="none"
    >
      <path className="stroke s1" d="M3 10.6 C 25 5.2, 47 12.8, 72 7.6 S 108 9.4, 117 4.4" />
      <path className="stroke s2" d="M14 13.6 C 42 10.4, 72 14.2, 103 11" />
    </svg>
  );
}

/** From a note toward the button on its left: a curve, and a head of two short strokes. */
export function HandArrow() {
  return (
    <svg className="hand hand-arrow" viewBox="0 0 86 52" aria-hidden="true" focusable="false">
      <path className="stroke s1" d="M82 34 C 62 44, 34 40, 11 15" />
      <path className="stroke s2" d="M21.4 18.7 L 11 15 L 13.8 25.6" />
    </svg>
  );
}
