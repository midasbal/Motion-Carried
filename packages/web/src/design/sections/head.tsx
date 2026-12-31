import { type ReactNode, useEffect, useRef } from "react";
import { ease, enter, follow, segment, setVar } from "./frame.js";

export interface HeadProps {
  /** The heading's lines; `Key` (marks.tsx) marks a word of it that gets the hand-drawn underline. */
  readonly title: ReactNode;
  readonly text?: ReactNode;
  /** The heading sits in one column of a side-by-side section. */
  readonly stacked?: boolean;
}

/**
 * The entrance every section heading of the page shares: the heading rises a short way into place and
 * a beat after it the lead does, over the same distance and with the same easing; the underline under
 * a key word, where there is one, draws last. All of it is one pure function of where the block sits
 * in the window, so scrolling back lowers it again exactly; with reduced motion it is in place. The
 * section's number and name are on its sheet's tab, not here.
 */
export function SectionHead({ title, text, stacked }: HeadProps) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    return follow(el, (box, vh) => {
      setVar(el, "--hi", ease(enter(box.top, vh, 0.96, 0.7)));
      setVar(el, "--di", ease(enter(box.top, vh, 0.9, 0.62)));
      setVar(el, "--ue", ease(segment(enter(box.top, vh, 0.9, 0.4), 0.35, 1)));
    });
  }, []);
  return (
    <header className={stacked === true ? "sh sh-stacked" : "sh"} ref={ref}>
      <h2 className="sh-title">{title}</h2>
      {text !== undefined && <p className="sh-text">{text}</p>}
    </header>
  );
}
