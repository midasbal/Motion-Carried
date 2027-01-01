import { type RefObject, useEffect, useRef } from "react";
import { clamp01, ease, enter, follow, segment, setVar } from "./sections/frame.js";
import "./count.css";

/**
 * A figure that counts up to its recorded value as the page scrolls it into view, and ends exactly on
 * it. The real text (`final`) is in the markup for readers, screen readers and the page without
 * script: it takes the width and is what is read. A second layer, hidden from assistive technology,
 * shows the count on top of it, so the figure never changes the width of its line. The count is a
 * pure function of where the figure sits in the window, so scrolling back counts down again; with
 * reduced motion no script runs and the figure is its final text.
 *
 * `at(p)` gives the text at progress `p` (0 to 1); it is called only while the figure is moving and
 * the last call, at 1, is the final text itself.
 */
export function Count({
  final,
  at,
  align = "start",
  className,
  from = 1,
  to = 0.82,
}: {
  readonly final: string;
  readonly at: (p: number) => string;
  readonly align?: "start" | "end";
  readonly className?: string;
  /** Where in the window (as a fraction of its height from the top) the count begins and ends. */
  readonly from?: number;
  readonly to?: number;
}) {
  const now = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = now.current;
    if (!el) return;
    return follow(el, (box, vh) => {
      const p = ease(enter(box.top, vh, from, to));
      const text = p >= 1 ? final : at(p);
      if (el.textContent !== text) el.textContent = text;
    });
  }, [final, at, from, to]);
  return (
    <span className={`count count-${align}${className === undefined ? "" : ` ${className}`}`}>
      <span className="count-final">{final}</span>
      <span className="count-now" ref={now} aria-hidden="true">
        {final}
      </span>
    </span>
  );
}

/** A whole number that counts up to `n`, with whatever text follows it. */
export const wholeTo =
  (n: number, after = ""): ((p: number) => string) =>
  (p) =>
    `${Math.round(n * p)}${after}`;

/**
 * An amount in lumens (as written, with its commas and decimals) that counts to its recorded text:
 * the digits run as a plain number of stroops from zero, written with the same grouping and as many
 * decimals as the final text has. `final` is e.g. "+10,000", "-1.2345678", "9,996.7654322".
 */
export function amountAt(final: string): (p: number) => string {
  const sign = final.startsWith("+") || final.startsWith("-") ? (final[0] ?? "") : "";
  const body = sign === "" ? final : final.slice(1);
  const [whole = "0", frac = ""] = body.split(".");
  const target = Number(`${whole.replaceAll(",", "")}.${frac === "" ? "0" : frac}`);
  const places = frac.length;
  return (p) => {
    const v = target * p;
    const [w = "0", f = ""] = v.toFixed(places).split(".");
    // No sign on a figure that is still nothing at this precision ("-0" never shows).
    const shown = Number(v.toFixed(places)) === 0 ? "" : sign;
    return `${shown}${Number(w).toLocaleString("en-US")}${places === 0 ? "" : `.${f}`}`;
  };
}

/** A tick that draws itself by `--tk1` or `--tk2` of the element it sits in (`useTickProgress`): the ticks of "2 of 2" come one by one. */
export function Tick({ n }: { readonly n: number }) {
  return (
    <svg className={`tick tick-${n}`} viewBox="0 0 20 16" aria-hidden="true" focusable="false">
      <path pathLength="1" d="M2.5 8.6 L7.6 13.2 L17.5 2.6" />
    </svg>
  );
}

/** Sets `--tk` (0 to 1) on an element as it comes into view, for `Tick` to draw by, in step with a `Count`. */
export function useTickProgress(ref: RefObject<HTMLElement | null>, from = 1, to = 0.82): void {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    return follow(el, (box, vh) => {
      setVar(el, "--tk", clamp01(enter(box.top, vh, from, to)));
      setVar(el, "--tk1", ease(segment(enter(box.top, vh, from, to), 0.35, 0.7)));
      setVar(el, "--tk2", ease(segment(enter(box.top, vh, from, to), 0.7, 1)));
    });
  }, [ref, from, to]);
}
