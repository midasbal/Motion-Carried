import { useEffect, useRef } from "react";
import { REFERENCE_PACKS } from "../../data/reference.js";
import { amountAt, Count } from "../count.js";
import { Key, Note } from "../marks.js";
import { Sheet } from "../sheet.js";
import {
  BOOKS_PROOF,
  CLOSING_BALANCE,
  lumens,
  MOVEMENTS,
  OPENING_LEDGER,
  ORDER,
  PROVED_THROUGH,
} from "./facts.js";
import { clamp01, ease, enter, follow, setAttr, setVar } from "./frame.js";
import { SectionHead } from "./head.js";
import "./books.css";

// The chart's own space: ledgers along the bottom, lumens up the side, the axis starting at 9,996.
const W = 1000;
const H = 350;
const PLOT = { l: 78, r: 976, t: 34, b: 288 };
const Y0 = 9996;
const Y1 = 10001;
const X0 = OPENING_LEDGER;
const X1 = PROVED_THROUGH;

const px = (ledger: number): number => PLOT.l + ((ledger - X0) / (X1 - X0)) * (PLOT.r - PLOT.l);
const py = (xlm: number): number => PLOT.b - ((xlm - Y0) / (Y1 - Y0)) * (PLOT.b - PLOT.t);
const xlm = (stroops: bigint): number => Number(stroops) / 1e7;

/** The line: from the bottom of the plot (the account held nothing), up at the funding, down a step at each payment. */
function linePath(): string {
  const parts = [
    `M${px(X0).toFixed(1)} ${PLOT.b}`,
    `L${px(MOVEMENTS[0]?.ledger ?? X0).toFixed(1)} ${PLOT.b}`,
  ];
  let before = 0;
  for (const m of MOVEMENTS) {
    const after = xlm(m.after);
    parts.push(`L${px(m.ledger).toFixed(1)} ${py(Math.max(before, Y0)).toFixed(1)}`);
    parts.push(`L${px(m.ledger).toFixed(1)} ${py(after).toFixed(1)}`);
    before = after;
  }
  parts.push(`L${px(X1).toFixed(1)} ${py(xlm(CLOSING_BALANCE)).toFixed(1)}`);
  return parts.join("");
}

interface Stage {
  readonly name: string;
  /** The recorded figure and what follows it ("XLM", "XLM each"): the figure counts to its value. */
  readonly value: string;
  readonly rest: string;
  readonly where: string;
  /** Where along the chart the stage starts, 0 to 1. */
  readonly from: number;
}

const frac = (ledger: number): number => (ledger - X0) / (X1 - X0);

const STAGES: readonly Stage[] = [
  { name: "Opens", value: "0", rest: " XLM", where: `ledger ${OPENING_LEDGER}`, from: 0 },
  {
    name: "Funded",
    value: "+10,000",
    rest: " XLM",
    where: `ledger ${MOVEMENTS[0]?.ledger}`,
    from: frac(MOVEMENTS[0]?.ledger ?? X0),
  },
  {
    name: "A payout",
    value: lumens(MOVEMENTS[1]?.delta ?? 0n),
    rest: " XLM",
    where: `ledger ${MOVEMENTS[1]?.ledger}`,
    from: frac(MOVEMENTS[1]?.ledger ?? X0),
  },
  {
    name: "Standing order, twice",
    value: lumens(MOVEMENTS[2]?.delta ?? 0n),
    rest: " XLM each",
    where: `ledgers ${ORDER.sent[0].ledger} and ${ORDER.sent[1].ledger}`,
    from: frac(MOVEMENTS[2]?.ledger ?? X0),
  },
  {
    name: "Closes",
    value: lumens(CLOSING_BALANCE),
    rest: " XLM",
    where: `ledger ${PROVED_THROUGH}`,
    // Lit as the line reaches its end, and fully lit once it has been drawn whole.
    from: frac(PROVED_THROUGH) - 0.02,
  },
];

const TICKS_X = [6459650, 6459675, 6459700, 6459725, 6459750];
const TICKS_Y = [9996, 9997, 9998, 9999, 10000, 10001];

/** The balance at a ledger, as the chart draws it (nothing before the funding). */
function balanceAt(ledger: number): number {
  let b = 0n;
  for (const m of MOVEMENTS) if (m.ledger <= ledger) b = m.after;
  return xlm(b);
}

/**
 * The books as a line: five labelled stages above, and the reference treasury's lumen balance by
 * ledger drawn from left to right as the section crosses the window, the stage the line has reached
 * lit. Drawing is a function of scroll position (reversible); with reduced motion it is drawn whole.
 */
export function Books() {
  const sec = useRef<HTMLDivElement>(null);
  const cursorLine = useRef<SVGLineElement>(null);
  const cursorDot = useRef<SVGCircleElement>(null);
  useEffect(() => {
    const el = sec.current;
    const cl = cursorLine.current;
    const cd = cursorDot.current;
    if (!el || !cl || !cd) return;
    // Where the drawing has got to, 0 to 1: the line's front is a vertical rule with a dot on the balance.
    const place = (d: number): void => {
      setVar(el, "--dr", d);
      const ledger = X0 + d * (X1 - X0);
      const x = px(ledger);
      const y = d <= 0 ? PLOT.b : py(Math.max(Y0, balanceAt(ledger)));
      setAttr(cl, "x1", x.toFixed(2));
      setAttr(cl, "x2", x.toFixed(2));
      setAttr(cd, "cx", x.toFixed(2));
      setAttr(cd, "cy", y.toFixed(2));
    };
    // Drawn whole to begin with (and for good with reduced motion); the scroll then takes it back.
    place(1);
    // The line draws itself once the chart has come up the window, a beat after the words and figures.
    return follow(el, (box, vh) => place(ease(clamp01(enter(box.top, vh, 0.8, 0.3)))));
  }, []);
  return (
    <Sheet n="05" name="The books" tone="green" className="sheet-bk" labelledBy="bk-title">
      <div className="bk-in">
        <SectionHead
          lead={5}
          title={
            <span id="bk-title">
              Every lumen <Key shape="double">accounted for.</Key>
            </span>
          }
          text="The treasury's balance, movement by movement, from the ledger it opened in to the one its books were closed at."
        />
        <div className="bk-body" ref={sec}>
          <ol className="bk-stages">
            {STAGES.map((s, i) => (
              <li
                className="bk-stage"
                key={s.name}
                data-rise={2 + i * 0.6}
                ref={(n) => {
                  if (n) {
                    n.style.setProperty("--from", s.from.toFixed(4));
                    n.style.setProperty("--to", (STAGES[i + 1]?.from ?? 1.0001).toFixed(4));
                  }
                }}
              >
                <p className="bk-where">{s.where}</p>
                <p className="bk-name">{s.name}</p>
                <p className="bk-value">
                  {s.value === "0" ? (
                    s.value
                  ) : (
                    <Count final={s.value} at={amountAt(s.value)} align="end" />
                  )}
                  {s.rest}
                </p>
                <span className="bk-bar" aria-hidden="true" />
              </li>
            ))}
          </ol>
          <figure className="bk-figure">
            <svg
              className="bk-chart"
              data-rise="3"
              viewBox={`0 0 ${W} ${H}`}
              role="img"
              aria-label={`The reference treasury's lumen balance from ledger ${X0} to ledger ${X1}: funded with 10,000, then three payments out, closing at ${lumens(CLOSING_BALANCE)}.`}
            >
              <defs>
                <clipPath id="bk-reveal">
                  <rect
                    className="bk-reveal"
                    x={PLOT.l - 4}
                    y="0"
                    width={PLOT.r - PLOT.l + 8}
                    height={H}
                  />
                </clipPath>
              </defs>
              <rect
                className="bk-plot"
                x={PLOT.l}
                y={PLOT.t}
                width={PLOT.r - PLOT.l}
                height={PLOT.b - PLOT.t}
              />
              {TICKS_Y.map((v) => (
                <g key={v}>
                  <line className="bk-grid" x1={PLOT.l} x2={PLOT.r} y1={py(v)} y2={py(v)} />
                  <text className="bk-tick" x={PLOT.l - 12} y={py(v) + 4} textAnchor="end">
                    {v.toLocaleString("en-US")}
                  </text>
                </g>
              ))}
              <g className="bk-xs">
                {TICKS_X.map((v) => (
                  <g key={v}>
                    <line className="bk-grid" x1={px(v)} x2={px(v)} y1={PLOT.t} y2={PLOT.b} />
                    <text className="bk-tick" x={px(v)} y={PLOT.b + 24} textAnchor="middle">
                      {v.toLocaleString("en-US")}
                    </text>
                  </g>
                ))}
              </g>
              <text className="bk-axis" x={PLOT.l} y={PLOT.t - 12}>
                XLM, axis from 9,996
              </text>
              <text className="bk-axis" x={PLOT.r} y={H - 6} textAnchor="end">
                ledger
              </text>
              <g clipPath="url(#bk-reveal)">
                <path className="bk-line" d={linePath()} fill="none" />
                {MOVEMENTS.map((m) => (
                  <circle
                    className="bk-dot"
                    key={m.ledger}
                    r="5"
                    cx={px(m.ledger)}
                    cy={py(xlm(m.after))}
                  />
                ))}
              </g>
              <line className="bk-cursor-line" ref={cursorLine} y1={PLOT.t} y2={PLOT.b} />
              <circle className="bk-cursor-dot" ref={cursorDot} r="6.5" />
              <g className="bk-notes">
                <text
                  className="bk-note"
                  x={px(MOVEMENTS[0]?.ledger ?? X0) + 12}
                  y={py(10000) + 24}
                >
                  Funded
                </text>
                <text
                  className="bk-note"
                  x={px(MOVEMENTS[1]?.ledger ?? X0) + 12}
                  y={py(9999.5) + 4}
                >
                  Payout
                </text>
                <text
                  className="bk-note"
                  x={px(MOVEMENTS[2]?.ledger ?? X0) - 8}
                  y={py(9997.9) + 26}
                  textAnchor="end"
                >
                  Standing order, twice
                </text>
                <text
                  className="bk-note"
                  x={px(X1) - 10}
                  y={py(xlm(CLOSING_BALANCE)) + 34}
                  textAnchor="end"
                >
                  {`Closes at ${lumens(CLOSING_BALANCE)}`}
                </text>
              </g>
            </svg>
            <figcaption className="bk-proof" data-rise="5">
              <span>The audit pack records: {BOOKS_PROOF} The difference is 0.</span>
              <a className="link-line" href={REFERENCE_PACKS["smart-honest"].file} download>
                Download the audit pack
              </a>
            </figcaption>
            <Note aim="ul" className="bk-note-hand">
              difference: <span className="bk-zero">0</span>
            </Note>
          </figure>
        </div>
      </div>
    </Sheet>
  );
}
