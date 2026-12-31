import { type ReactNode, useEffect, useRef } from "react";
import {
  ease,
  enter,
  follow,
  prefersReducedMotion,
  segment,
  setAttr,
  setVar,
} from "./sections/frame.js";
import "./sheet.css";

/** One of the four hues the sheets rotate through (tokens.css: `--tone-blue` and the others). */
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

/**
 * One sheet of the landing's ledger: the page's own paper laid on the page with a hard top edge, a
 * darker plate showing just above that edge, and an index tab in the sheet's colour carrying its
 * number and name. The tabs are what separate the sections. As the page scrolls the next sheet
 * slides up over this one, which stays in place beneath it (CSS `position: sticky`, so it runs
 * backwards exactly); a sheet taller than the window stays in place only once its own end has come
 * into view, so every part of it can be read. The sheet's height is measured here for that (`--sh-h`).
 * `--se` (0 to 1) is how far the sheet has come up into the window, which the hand-drawn notes
 * inside it draw themselves by.
 */
export function Sheet({ n, name, tone, labelledBy, id, className, children }: SheetProps) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || prefersReducedMotion()) return;
    const measure = (): void => setVar(el, "--sh-h", `${el.offsetHeight}px`);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    const header = document.querySelector(".site-header");
    const tab = el.querySelector(".sheet-tab");
    const stop = follow(el, (box, vh) => {
      // Once laid down under its tab, a sheet paints the paper above its edge, so whatever a taller
      // sheet beneath it still shows up there is covered.
      const laidDown = (header?.getBoundingClientRect().bottom ?? 0) + (tab?.clientHeight ?? 0);
      setAttr(el, "data-laid", box.top <= laidDown + 1.5 ? "1" : "0");
      const up = enter(box.top, vh, 0.8, 0.22);
      setVar(el, "--se", ease(segment(up, 0.25, 1)));
      // The underline of a heading that is not a SectionHead (the verify box, the closing) draws by the sheet.
      setVar(el, "--ue", ease(segment(up, 0.4, 1)));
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
