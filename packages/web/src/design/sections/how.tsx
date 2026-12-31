import { useEffect, useRef } from "react";
import {
  CLOSING_BALANCE,
  lumens,
  MOVEMENTS,
  OPENING_LEDGER,
  PAYOUT,
  PROVED_THROUGH,
  STEPS,
} from "./facts.js";
import { clamp01, ease, follow, segment, setAttr, setVar } from "./frame.js";
import { Key, SectionHead } from "./head.js";
import {
  balancePoints,
  decimalsFor,
  levels,
  STEP_COUNT,
  tickText,
  viewAt,
  weights,
} from "./how-chart.js";
import "./how.css";

const NS = "http://www.w3.org/2000/svg";

/** The five steps of the reference payout: the words are new copy, every figure in them is the record's. */
const COPY: readonly { readonly title: string; readonly text: string; readonly fact: string }[] = [
  {
    title: "Someone proposes a payout.",
    text: "A proposal says what the chain should do: send 1.2345678 XLM to GD3DWQ\u2026ECK4. Its id is computed from the payout's own bytes, so it cannot be changed without becoming a different proposal.",
    fact: `Opened with the treasury read at ledger ${STEPS[0]?.ledger}`,
  },
  {
    title: "Each signer's device recomputes it.",
    text: "Before anyone approves, their own device rebuilds the proposal from the bytes and compares. It does not take the pool's word for what it is about to sign. A lying pool is refused.",
    fact: `First approval seen in ledger ${STEPS[1]?.ledger}`,
  },
  {
    title: "Two passkeys approve.",
    text: "The rule for this payout asks for two of the three passkeys. The second approval makes the proposal ready, and nothing else is needed.",
    fact: `Second approval seen in ledger ${STEPS[2]?.ledger}`,
  },
  {
    title: "The chain executes it.",
    text: "The treasury sends exactly what was approved, once. The balance steps down by 1.2345678 XLM and by nothing else.",
    fact: `Executed in ledger ${STEPS[3]?.ledger}`,
  },
  {
    title: "The books prove it.",
    text: "Every movement from the opening balance adds up to the balance the chain itself reports. The difference is 0.",
    fact: `Proved through ledger ${STEPS[4]?.ledger}`,
  },
];

// ------------------------------------------------------------------ the chart

const W = 640;
const H = 470;
const PLOT = { l: 84, r: W - 26, t: 62, b: H - 50 };

const el = <K extends keyof SVGElementTagNameMap>(
  name: K,
  attrs: Record<string, string> = {},
  parent?: Element,
): SVGElementTagNameMap[K] => {
  const node = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  parent?.appendChild(node);
  return node;
};

interface LevelEls {
  readonly lines: SVGPathElement;
  readonly labels: SVGGElement;
  readonly texts: Map<string, SVGTextElement>;
}

/**
 * The tick marks of one axis. Each level of marks is one path for its lines and one group for its
 * numbers, so a frame writes a few attributes per level rather than several per mark; a level
 * is made when first needed and hidden when its zoom has passed.
 */
function ticks(group: SVGGElement, horizontal: boolean) {
  const pool = new Map<number, LevelEls>();
  return (min: number, max: number): void => {
    const seen = new Set<number>();
    const length = horizontal ? PLOT.r - PLOT.l : PLOT.b - PLOT.t;
    const px = (v: number): number =>
      horizontal
        ? PLOT.l + ((v - min) / (max - min)) * length
        : PLOT.b - ((v - min) / (max - min)) * length;
    const list = levels(min, max, length);
    const decimals = decimalsFor(list);
    for (const level of list) {
      seen.add(level.key);
      let l = pool.get(level.key);
      if (!l) {
        l = {
          lines: el("path", { class: "how-grid" }, group),
          labels: el("g", {}, group),
          texts: new Map(),
        };
        pool.set(level.key, l);
      }
      let d = "";
      for (const v of level.values) {
        const at = px(v).toFixed(1);
        d += horizontal ? `M${at} ${PLOT.t}V${PLOT.b}` : `M${PLOT.l} ${at}H${PLOT.r}`;
      }
      setAttr(l.lines, "d", d);
      setAttr(l.lines, "opacity", level.line.toFixed(3));
      setAttr(l.lines, "display", "");
      const showText = level.label >= 0.01;
      setAttr(l.labels, "display", showText ? "" : "none");
      if (!showText) continue;
      setAttr(l.labels, "opacity", level.label.toFixed(3));
      const live = new Set<string>();
      for (const v of level.values) {
        const key = v.toFixed(7);
        live.add(key);
        let t = l.texts.get(key);
        if (!t) {
          t = el("text", { class: "how-tick" }, l.labels);
          if (horizontal) setAttr(t, "text-anchor", "middle");
          else setAttr(t, "text-anchor", "end");
          l.texts.set(key, t);
        }
        const label = tickText(v, decimals);
        if (t.textContent !== label) t.textContent = label;
        if (horizontal) {
          setAttr(t, "x", px(v).toFixed(1));
          setAttr(t, "y", String(PLOT.b + 22));
        } else {
          setAttr(t, "x", String(PLOT.l - 10));
          setAttr(t, "y", (px(v) + 3.5).toFixed(1));
        }
        setAttr(t, "display", "");
      }
      for (const [key, t] of l.texts) if (!live.has(key)) setAttr(t, "display", "none");
    }
    for (const [key, l] of pool) {
      if (seen.has(key)) continue;
      setAttr(l.lines, "display", "none");
      setAttr(l.labels, "display", "none");
    }
  };
}

const clampPx = (v: number): number => Math.max(-6000, Math.min(6000, v));

function drawChart(svg: SVGSVGElement, p: number) {
  const q = (s: string): Element => svg.querySelector(s) as Element;
  const xg = ticks(q(".how-gx") as SVGGElement, true);
  const yg = ticks(q(".how-gy") as SVGGElement, false);
  const line = q(".how-line");
  const cursor = q(".how-cursor");
  const dot = q(".how-cursor-dot");
  const clabel = q(".how-cursor-label");
  const dots = [...svg.querySelectorAll(".how-move")];
  const rail = [...svg.querySelectorAll(".how-rail")];
  const notes = [...svg.querySelectorAll<SVGTextElement>(".how-note")];
  const points = balancePoints();
  let last = "";
  const draw = (pos: number): void => {
    const v = viewAt(pos);
    const w = weights(pos);
    const f = clamp01(pos) * STEP_COUNT;
    // While a step holds, nothing on the chart changes: the frame is a few comparisons.
    const marked = STEPS.map((_, i) =>
      clamp01(1 - Math.abs(f - 0.5 - i) * 1.4) > 0.5 ? 1 : 0,
    ).join("");
    const key = `${v.x0},${v.x1},${v.y0},${v.y1},${v.cursor}|${w.map((n) => n.toFixed(3)).join()}|${marked}`;
    if (key === last) return;
    last = key;
    const x = (ledger: number): number =>
      PLOT.l + ((ledger - v.x0) / (v.x1 - v.x0)) * (PLOT.r - PLOT.l);
    const y = (xlm: number): number => PLOT.b - ((xlm - v.y0) / (v.y1 - v.y0)) * (PLOT.b - PLOT.t);
    xg(v.x0, v.x1);
    yg(v.y0, v.y1);
    setAttr(
      line,
      "d",
      points
        .map(
          ([l, b], i) =>
            `${i === 0 ? "M" : "L"}${clampPx(x(l)).toFixed(2)} ${clampPx(y(b)).toFixed(2)}`,
        )
        .join(""),
    );
    // The cursor: a vertical line at the step's ledger, a dot on the balance there, the ledger beside it.
    const cx = x(v.cursor);
    setAttr(cursor, "x1", cx.toFixed(2));
    setAttr(cursor, "x2", cx.toFixed(2));
    setAttr(cursor, "y1", String(PLOT.t - 14));
    setAttr(cursor, "y2", String(PLOT.b));
    const balance = balanceAtCursor(v.cursor);
    const cy = y(balance);
    setAttr(dot, "cx", cx.toFixed(2));
    setAttr(dot, "cy", clampPx(cy).toFixed(2));
    setAttr(clabel, "x", (cx > PLOT.r - 120 ? cx - 8 : cx + 8).toFixed(2));
    setAttr(clabel, "text-anchor", cx > PLOT.r - 120 ? "end" : "start");
    setAttr(clabel, "y", String(PLOT.b - 10));
    clabel.textContent = `ledger ${Math.round(v.cursor).toLocaleString("en-US")}`;
    // Where each movement of the books sits on the line.
    dots.forEach((d, i) => {
      const m = MOVEMENTS[i];
      if (!m) return;
      setAttr(d, "cx", x(m.ledger).toFixed(2));
      setAttr(d, "cy", clampPx(y(Number(m.after) / 1e7)).toFixed(2));
    });
    // The numbered steps along the top rail, the one in view filled.
    rail.forEach((g, i) => {
      const s = STEPS[i];
      if (!s) return;
      const sx = x(s.ledger);
      const on = sx >= PLOT.l - 1 && sx <= PLOT.r + 1;
      setAttr(g, "display", on ? "" : "none");
      setAttr(g, "transform", `translate(${sx.toFixed(2)} 0)`);
      // A marker that would sit on top of the one before it lets go of the room, fading with the gap.
      const before = STEPS[i - 1];
      const gap = before ? sx - x(before.ledger) : 99;
      setAttr(g, "opacity", ease(segment(gap, 15, 27)).toFixed(3));
      const active = clamp01(1 - Math.abs(f - 0.5 - i) * 1.4);
      setAttr(g, "data-on", active > 0.5 ? "1" : "0");
    });
    // Labels written on the chart itself, each shown with the step it belongs to.
    for (const n of notes) {
      const ledger = Number(n.dataset.ledger);
      const at = Number(n.dataset.at);
      const shows = (n.dataset.steps ?? "").split(",").map(Number);
      const o = Math.max(...shows.map((i) => w[i] ?? 0));
      const nx = x(ledger);
      setAttr(n, "x", (nx + Number(n.dataset.dx)).toFixed(2));
      setAttr(n, "y", clampPx(y(at) + Number(n.dataset.dy)).toFixed(2));
      setAttr(n, "text-anchor", Number(n.dataset.dx) < 0 ? "end" : "start");
      setAttr(n, "opacity", nx > PLOT.l && nx < PLOT.r ? o.toFixed(3) : "0");
    }
  };
  draw(p);
  return draw;
}

function balanceAtCursor(ledger: number): number {
  let b = 0n;
  for (const m of MOVEMENTS) if (m.ledger <= ledger) b = m.after;
  return Number(b) / 1e7;
}

// ------------------------------------------------------------------ the section

const STATIC_QUERY = "(prefers-reduced-motion: reduce), (max-height: 34rem)";

/**
 * The pinned section. The page pins it while the visitor scrolls through five stretches, one a step.
 * On the left the large step number, heading and words change; on the right the chart of the same
 * payout moves and zooms to the step. Both are one function of how far through the pinned stretch
 * the page is, so scrolling back runs them backwards exactly, and it releases at both ends. With
 * reduced motion, or in a window too short to pin, the steps are a plain list beside the whole chart.
 */
export function How() {
  const track = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const steps = useRef<(HTMLLIElement | null)[]>([]);
  const bars = useRef<(HTMLSpanElement | null)[]>([]);
  useEffect(() => {
    const t = track.current;
    const svg = svgRef.current;
    if (!t || !svg) return;
    const draw = drawChart(svg, 1);
    const staticLayout = window.matchMedia(STATIC_QUERY).matches;
    const paint = (p: number): void => {
      draw(p);
      const w = weights(p);
      steps.current.forEach((s, i) => {
        if (!s) return;
        setVar(s, "--w", staticLayout ? 1 : ease(w[i] ?? 0));
      });
      const f = clamp01(p) * STEP_COUNT;
      bars.current.forEach((b, i) => {
        if (b) setVar(b, "--sp", staticLayout ? 1 : segment(f, i, i + 1));
      });
    };
    if (staticLayout) {
      paint(1);
      return;
    }
    paint(0);
    return follow(t, (box, vh) => {
      const range = box.height - vh;
      paint(range > 0 ? clamp01(-box.top / range) : 0);
    });
  }, []);
  return (
    <section className="lp-band lp-night how" aria-labelledby="how-title">
      <div className="lp-in">
        <SectionHead
          night
          label="How it works"
          title={
            <span id="how-title">
              One payout, <Key>start to finish.</Key>
            </span>
          }
          text="This is the reference treasury's first payout, drawn from its recorded ledgers. Scroll through it."
        />
      </div>
      <div className="how-track" ref={track}>
        <div className="how-stage">
          <div className="how-left">
            <ol className="how-steps">
              {COPY.map((c, i) => (
                <li
                  className="how-step"
                  key={c.title}
                  ref={(n) => {
                    steps.current[i] = n;
                  }}
                >
                  <p className="how-num" aria-hidden="true">
                    {String(i + 1).padStart(2, "0")}
                  </p>
                  <h3 className="how-title">{c.title}</h3>
                  <p className="how-text">{c.text}</p>
                  <p className="how-fact">{c.fact}</p>
                </li>
              ))}
            </ol>
            <div className="how-bars" aria-hidden="true">
              {COPY.map((c, i) => (
                <span
                  key={c.title}
                  className="how-bar"
                  ref={(n) => {
                    bars.current[i] = n;
                  }}
                />
              ))}
            </div>
          </div>
          <figure className="how-figure">
            <svg
              ref={svgRef}
              className="how-chart"
              viewBox={`0 0 ${W} ${H}`}
              role="img"
              aria-label={`The reference treasury's lumen balance by ledger, from ledger ${OPENING_LEDGER} to ${PROVED_THROUGH}, with the five steps of the first payout marked.`}
            >
              <defs>
                <clipPath id="how-clip">
                  <rect
                    x={PLOT.l}
                    y={PLOT.t - 14}
                    width={PLOT.r - PLOT.l}
                    height={PLOT.b - PLOT.t + 14}
                  />
                </clipPath>
              </defs>
              <rect
                className="how-plot"
                x={PLOT.l}
                y={PLOT.t}
                width={PLOT.r - PLOT.l}
                height={PLOT.b - PLOT.t}
              />
              <g className="how-gx" />
              <g className="how-gy" />
              <g clipPath="url(#how-clip)">
                <path className="how-line" fill="none" />
                {MOVEMENTS.map((m) => (
                  <circle className="how-move" r="3.4" key={m.ledger} />
                ))}
                <line className="how-cursor" />
                <circle className="how-cursor-dot" r="5.5" />
              </g>
              {STEPS.map((s, i) => (
                <g className="how-rail" key={s.id}>
                  <line x1="0" x2="0" y1={PLOT.t - 17} y2={PLOT.t} className="how-stem" />
                  <circle cy={PLOT.t - 28} r="11" className="how-rail-dot" />
                  <text y={PLOT.t - 24} textAnchor="middle" className="how-rail-n">
                    {i + 1}
                  </text>
                </g>
              ))}
              <text className="how-cursor-label" />
              <text
                className="how-note"
                data-ledger={MOVEMENTS[0]?.ledger}
                data-at="10000"
                data-dx="10"
                data-dy="22"
                data-steps="0,1,4"
              >
                Funded: 10,000 XLM
              </text>
              <text
                className="how-note"
                data-ledger={PAYOUT.executedLedger}
                data-at="9999.4"
                data-dx="12"
                data-dy="0"
                data-steps="3"
              >
                {`Sent: ${lumens(-(MOVEMENTS[1]?.delta ?? 0n))} XLM`}
              </text>
              <text
                className="how-note"
                data-ledger={PROVED_THROUGH}
                data-at={String(Number(CLOSING_BALANCE) / 1e7)}
                data-dx="-10"
                data-dy="-16"
                data-steps="4"
              >
                {`Closing: ${lumens(CLOSING_BALANCE)} XLM`}
              </text>
              <text className="how-axis" x={PLOT.l - 10} y={PLOT.t - 6} textAnchor="end">
                XLM
              </text>
              <text className="how-axis" x={PLOT.r} y={H - 8} textAnchor="end">
                ledger
              </text>
            </svg>
            <figcaption className="how-cap">
              The reference treasury's balance by ledger, recorded. Not live.
            </figcaption>
          </figure>
        </div>
      </div>
    </section>
  );
}
