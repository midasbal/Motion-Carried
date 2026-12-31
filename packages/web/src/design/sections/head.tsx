import { type ReactNode, useEffect, useRef } from "react";
import { ease, enter, follow, segment, setVar } from "./frame.js";
import { MarkSparkle, MarkUnderline } from "./marks.js";

export interface HeadProps {
  /** The small mono label above the heading. */
  readonly label?: string;
  /** A sparkle before the label (used once or twice on the page, not on every section). */
  readonly sparkle?: boolean;
  /** The heading's lines; `mark` is a word of it that gets the hand-drawn underline. */
  readonly title: ReactNode;
  readonly text?: ReactNode;
  /** On a dark band. */
  readonly night?: boolean;
  readonly id?: string;
}

/**
 * The entrance every section heading of the page shares: the large heading slides in from the right,
 * a beat after it the plain description slides in from the left, and the underline under its key word
 * draws itself last. All three are one pure function of where the block sits in the window, so
 * scrolling back slides them out again exactly; with reduced motion they are in place.
 */
export function SectionHead({ label, sparkle, title, text, night, id }: HeadProps) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    return follow(el, (box, vh) => {
      setVar(el, "--hi", ease(enter(box.top, vh, 0.97, 0.6)));
      setVar(el, "--di", ease(enter(box.top, vh, 0.9, 0.5)));
      setVar(el, "--ue", ease(segment(enter(box.top, vh, 0.9, 0.34), 0.35, 1)));
    });
  }, []);
  return (
    <header className={`sh${night ? " sh-night" : ""}`} ref={ref} {...(id ? { id } : {})}>
      {label !== undefined && (
        <p className="sh-label">
          {sparkle && <MarkSparkle />}
          {label}
        </p>
      )}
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
