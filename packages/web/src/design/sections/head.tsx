import { type ReactNode, useEffect, useRef } from "react";
import { ease, enter, follow, segment, setVar } from "./frame.js";
import { MarkUnderline } from "./marks.js";

export interface HeadProps {
  /** The small mono label above the heading. */
  readonly label?: string;
  /** The heading's lines; `Key` marks a word of it that gets the hand-drawn underline. */
  readonly title: ReactNode;
  readonly text?: ReactNode;
  /** The heading sits in one column of a side-by-side section, with no rule of its own. */
  readonly stacked?: boolean;
}

/**
 * The entrance every section heading of the page shares: the heading rises a short way into place and
 * a beat after it the lead does, over the same distance and with the same easing; the underline under
 * a key word, where there is one, draws last. All of it is one pure function of where the block sits
 * in the window, so scrolling back lowers it again exactly; with reduced motion it is in place.
 */
export function SectionHead({ label, title, text, stacked }: HeadProps) {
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
      {label !== undefined && <p className="sh-label">{label}</p>}
      <h2 className="sh-title">{title}</h2>
      {text !== undefined && <p className="sh-text">{text}</p>}
    </header>
  );
}

/** The key word of a heading: its hand-drawn underline is drawn by the heading's entrance. */
export function Key({ children }: { children: string }) {
  return (
    <span className="key">
      {children}
      <MarkUnderline />
    </span>
  );
}
