import { type ReactNode, useEffect, useRef } from "react";
import {
  clamp01,
  ease,
  enter,
  follow,
  prefersReducedMotion,
  segment,
  setVar,
} from "./sections/frame.js";
import "./cards.css";
import "./sheet.css";

/** One of the four hues the sheets use (tokens.css: `--tone-blue` and the others). */
export type Tone = "blue" | "green" | "amber" | "red";

export interface SheetProps {
  /** The sheet's number on its tab, as written ("02"). */
  readonly n: string;
  /** The sheet's name on its tab ("What you get"). */
  readonly name: string;
  readonly tone: Tone;
  /** The id of the heading inside the sheet, which names the section for a screen reader. */
  readonly labelledBy?: string;
  /** The element's own id, where a link or a button scrolls to it. */
  readonly id?: string;
  readonly className?: string;
  readonly children: ReactNode;
}

/** The order of the arrival: the tab, then the head, then the content one block after another, then the notes. */
const TAB = { from: 0, to: 0.22 } as const;
// The head and its lead are read first, so they settle early: both are done while the sheet's top is
// still about two thirds of the way down the window.
const HEAD_START = 0.04;
const CONTENT_START = 0.3;
const STEP = 0.055;
const LAST_END = 0.94;
const SPAN = 0.26;

interface Block {
  readonly el: HTMLElement;
  /** Where the block's top sits below the sheet's top, laid out (a transform does not move it). */
  readonly rel: number;
  /** Where in the arrival the block begins, 0 to 1. */
  readonly start: number;
}

/** How far down the sheet an element sits, by layout alone, so a block that has moved by its own arrival reads the same. */
function offsetWithin(el: HTMLElement, root: HTMLElement): number {
  let y = 0;
  let n: HTMLElement | null = el;
  while (n && n !== root) {
    y += n.offsetTop;
    n = n.offsetParent as HTMLElement | null;
  }
  return y;
}

/**
 * One sheet of the landing's ledger: the page's own paper with a hard top edge, a darker plate showing
 * just above that edge, and an index tab in the sheet's colour carrying its number and name. The sheets
 * follow one another in the flow.
 *
 * The arrival is one function of how far the sheet has come up the window: the tab slides out from the
 * plate, the blocks marked `data-rise="n"` rise and fade in by their order n (0 and 1 are the heading
 * and its lead), and the underline of the heading and the note draw last (`--rd` on the block, which
 * the marks read). It completes while the sheet's top is still a fifth of the window down, well before
 * the section is centred. A block far below the first screen of a tall sheet follows its own place
 * instead, so it still arrives when it is reached. Everything is a pure function of the scroll
 * position, so scrolling back runs it backwards.
 */
export function Sheet({ n, name, tone, labelledBy, id, className, children }: SheetProps) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || prefersReducedMotion()) return;
    let blocks: Block[] = [];
    const measure = (): void => {
      const found = [...el.querySelectorAll<HTMLElement>("[data-rise]")];
      blocks = found
        .filter((b) => b.offsetParent !== null)
        .map((b) => {
          const order = Number(b.dataset.rise ?? "0");
          const start =
            order <= 1
              ? HEAD_START + order * 0.07
              : Math.min(LAST_END - SPAN, CONTENT_START + (order - 2) * STEP);
          return { el: b, rel: offsetWithin(b, el), start };
        });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    const stop = follow(el, (box, vh) => {
      const up = enter(box.top, vh, 0.92, 0.2);
      setVar(el, "--tp", ease(segment(up, TAB.from, TAB.to)));
      for (const b of blocks) {
        // Part of the sheet that is on the first screen follows the sheet; a part below it, its own place.
        const own = enter(box.top + b.rel, vh, 0.98, 0.7);
        const raw = b.rel < vh * 0.75 ? segment(up, b.start, b.start + SPAN) : own;
        setVar(b.el, "--rp", ease(raw));
        setVar(b.el, "--rd", ease(clamp01((raw - 0.5) * 2)));
      }
    });
    return () => {
      ro.disconnect();
      stop();
    };
  }, []);
  return (
    <section
      ref={ref}
      id={id}
      className={className === undefined ? "sheet" : `sheet ${className}`}
      data-tone={tone}
      aria-labelledby={labelledBy}
    >
      <p className="sheet-tab" aria-hidden="true">
        <span className="sheet-n">{n}</span>
        <span>{name}</span>
      </p>
      <div className="sheet-body">{children}</div>
    </section>
  );
}
