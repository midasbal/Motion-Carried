import { type ReactNode, useEffect, useRef } from "react";
import "./diagram.css";

/**
 * Diagram (diagram.css): the frame every figure of the docs is drawn in. The drawing is an SVG made
 * from the tokens' colours and the kit's own marks (paper, ink, plates, stamps, the slip and the
 * handwriting note); this part gives it its caption, a text equivalent for a screen reader, a box that
 * scrolls inside itself on a phone rather than shrinking the type, and the landing's arrival: the
 * parts carrying `className="dg-step"` come in one after another (`--i` is their turn) and a
 * line with `className="dg-draw"` draws itself. With reduced motion, or before the diagram is
 * reached, nothing waits: it is simply there.
 */
export function Diagram({
  title,
  caption,
  text,
  width,
  height,
  children,
  testId,
}: {
  /** What the figure shows, in a few words: its name. */
  readonly title: string;
  /** One sentence under the figure. */
  readonly caption: string;
  /** The figure in words, for those who cannot see it: every box and every arrow. */
  readonly text: string;
  /** The drawing's own size; its text is drawn at this size, shown at most 15% smaller before the box scrolls. */
  readonly width: number;
  readonly height: number;
  readonly children: ReactNode;
  readonly testId?: string;
}) {
  const fig = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = fig.current;
    if (!el) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced || typeof IntersectionObserver === "undefined") return;
    // Armed only when the diagram starts below the fold: one already in view is never hidden first.
    const top = el.getBoundingClientRect().top;
    if (top < window.innerHeight * 0.6) return;
    el.setAttribute("data-arm", "");
    const watch = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          el.setAttribute("data-in", "");
          watch.disconnect();
        }
      },
      { threshold: 0.3 },
    );
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  return (
    <figure className="dg" ref={fig} data-testid={testId}>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region must be reachable by keyboard */}
      {/* biome-ignore lint/a11y/useSemanticElements: a fieldset is a form group, this only names a scrolling region */}
      <div className="dg-scroll" tabIndex={0} role="group" aria-label={`Figure: ${title}`}>
        <svg
          className="dg-svg"
          viewBox={`0 0 ${width} ${height}`}
          style={{ minWidth: `${Math.round(width * 0.85)}px` }}
          role="img"
          aria-label={title}
          focusable="false"
        >
          {children}
        </svg>
      </div>
      <figcaption className="dg-cap">{caption}</figcaption>
      <p className="sr-only">{text}</p>
    </figure>
  );
}
