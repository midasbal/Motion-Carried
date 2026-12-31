import type { ReactNode } from "react";
import "./marks.css";

/**
 * The hand-drawn language of the landing below the film: an underline under one key word of every
 * heading, and a small arrow with a short handwritten note in every sheet, both in the sheet's own
 * colour (`--tone`). They are inline SVG and plain text. Each draws itself as a function of a custom
 * property its sheet sets (`--ue` for the underline, `--se` for the note), so it draws backwards when
 * the page is scrolled back, and is simply drawn when there is no motion.
 */

/** How an underline is drawn, so no two headings carry the same stroke. */
export type Underline = "overdraw" | "swoop" | "double" | "loop";

interface Shape {
  readonly box: string;
  readonly paths: readonly string[];
}

const SHAPES: Record<Underline, Shape> = {
  // Two strokes of different weight, slightly off each other, as a pen overdraws.
  overdraw: {
    box: "0 0 120 16",
    paths: [
      "M3 10.6 C 25 5.2, 47 12.8, 72 7.6 S 108 9.4, 117 4.4",
      "M14 13.6 C 42 10.4, 72 14.2, 103 11",
    ],
  },
  // One long stroke that dips, then flicks up at its end.
  swoop: {
    box: "0 0 120 16",
    paths: ["M3 11.5 C 24 14.6, 56 13.2, 84 8.4 C 98 6, 109 4.6, 117 2.6"],
  },
  // Two near-parallel lines, the second shorter and a little lower.
  double: {
    box: "0 0 120 16",
    paths: ["M3 6.2 C 38 3.6, 82 7.2, 117 3.8", "M9 12.8 C 44 10.2, 84 13.8, 109 10"],
  },
  // A line that makes one loose loop under the word and runs on.
  loop: {
    box: "0 0 120 24",
    paths: [
      "M3 14.5 C 20 17, 36 17.5, 49 14.5 C 60 11.8, 66 5, 58.5 4.6 C 49 4.2, 48 15, 62 19.4 C 78 23.4, 100 15.5, 117 8.4",
    ],
  },
};

/** Under a word, in the sheet's colour. Sized by the word: the box is its width and a little of its height. */
export function MarkUnderline({ shape = "overdraw" }: { shape?: Underline }) {
  const s = SHAPES[shape];
  return (
    <svg
      className={`mark mark-underline mark-${shape}`}
      viewBox={s.box}
      aria-hidden="true"
      focusable="false"
      preserveAspectRatio="none"
    >
      {s.paths.map((d, i) => (
        <path key={d} className={i === 0 ? "s1" : "s2"} pathLength="1" d={d} />
      ))}
    </svg>
  );
}

/** The key word of a heading: its hand-drawn underline is drawn by the heading's entrance. */
export function Key({ children, shape }: { children: string; shape?: Underline }) {
  return (
    <span className="key">
      {children}
      <MarkUnderline {...(shape === undefined ? {} : { shape })} />
    </span>
  );
}

/** Where the arrow's head points from the note: `ul` up and left, `ur` up and right, `dl` down and left, `dr` down and right. */
export type Aim = "ul" | "ur" | "dl" | "dr";

/**
 * A small hand-drawn arrow and a short handwritten note, pointing at the thing the note is about. The
 * words are written for the sheet they sit in. The place it sits in is the sheet's own style: this
 * only draws the two, with the arrow on the side of the words that its head points to.
 */
export function Note({
  children,
  aim = "ul",
  className,
}: {
  children: ReactNode;
  aim?: Aim;
  className?: string;
}) {
  return (
    <p
      className={`note note-${aim}${className === undefined ? "" : ` ${className}`}`}
      data-rise="9"
    >
      <svg className="note-arrow" viewBox="0 0 86 52" aria-hidden="true" focusable="false">
        <path className="s1" pathLength="1" d="M82 34 C 62 44, 34 40, 11 15" />
        <path className="s2" pathLength="1" d="M21.4 18.7 L 11 15 L 13.8 25.6" />
      </svg>
      <span className="note-words">{children}</span>
    </p>
  );
}
