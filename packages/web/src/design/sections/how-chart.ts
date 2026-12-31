/**
 * The maths of the "How it works" chart, kept free of the page so it can be tested: where the window
 * of the chart (the ledgers and the lumen balances it shows) is for a scroll position, which text
 * is in view, and which tick marks the axes carry at a zoom. Everything is a pure function of the
 * scroll position `p` (0 to 1), so the section runs backwards exactly when the page does.
 */

import {
  CLOSING_BALANCE,
  MOVEMENTS,
  OPENING_BALANCE,
  OPENING_LEDGER,
  PROVED_THROUGH,
  STEPS,
} from "./facts.js";
import { clamp01, ease, segment } from "./frame.js";

export const STEP_COUNT = STEPS.length;

/** What the chart shows: a range of ledgers, a range of balances in lumens, and where the cursor stands. */
export interface View {
  readonly x0: number;
  readonly x1: number;
  readonly y0: number;
  readonly y1: number;
  readonly cursor: number;
}

const xlm = (stroops: bigint): number => Number(stroops) / 1e7;

/** The view each step rests at: a few ledgers around the step while the payout is being made, the whole record at the end. */
export const VIEWS: readonly View[] = [
  { x0: 6459630, x1: 6459662, y0: 9997.6, y1: 10000.7, cursor: STEPS[0]?.ledger ?? 0 },
  { x0: 6459636, x1: 6459652, y0: 9997.6, y1: 10000.7, cursor: STEPS[1]?.ledger ?? 0 },
  { x0: 6459638, x1: 6459652, y0: 9997.6, y1: 10000.7, cursor: STEPS[2]?.ledger ?? 0 },
  { x0: 6459647, x1: 6459661, y0: 9998.1, y1: 10000.3, cursor: STEPS[3]?.ledger ?? 0 },
  {
    x0: OPENING_LEDGER - 4,
    x1: PROVED_THROUGH + 10,
    y0: -900,
    y1: 10900,
    cursor: STEPS[4]?.ledger ?? 0,
  },
];

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

/** Interpolates a range by its centre and the logarithm of its span, so a zoom feels the same at every depth. */
function between(a0: number, a1: number, b0: number, b1: number, t: number): [number, number] {
  const c = lerp((a0 + a1) / 2, (b0 + b1) / 2, t);
  const span = Math.exp(lerp(Math.log(a1 - a0), Math.log(b1 - b0), t));
  return [c - span / 2, c + span / 2];
}

/** How far into a step's own stretch the move to it is finished: the first part moves, the rest holds. */
const MOVE = 0.42;

/** Which step the position is in, how far into it, and how far the move from the step before has got. */
export function stepAt(p: number): { index: number; local: number; moved: number } {
  const f = clamp01(p) * STEP_COUNT;
  const index = Math.min(STEP_COUNT - 1, Math.floor(f));
  const local = f - index;
  return { index, local, moved: index === 0 ? 1 : ease(segment(local, 0, MOVE)) };
}

export function viewAt(p: number): View {
  const { index, moved } = stepAt(p);
  const to = VIEWS[index] ?? (VIEWS[0] as View);
  if (index === 0) return to;
  const from = VIEWS[index - 1] as View;
  const [x0, x1] = between(from.x0, from.x1, to.x0, to.x1, moved);
  // Balances span thousands at one end and a few lumens at the other: zoom those in the log of the span too.
  const [y0, y1] = between(from.y0, from.y1, to.y0, to.y1, moved);
  return { x0, x1, y0, y1, cursor: lerp(from.cursor, to.cursor, moved) };
}

/**
 * How visible the text of each step is: it fades in as the move to it finishes, holds, and fades out
 * as the next move begins. The last step stays to the end.
 */
export function weights(p: number): number[] {
  const f = clamp01(p) * STEP_COUNT;
  return Array.from({ length: STEP_COUNT }, (_, i) => {
    const fadeIn = i === 0 ? 1 : ease(segment(f, i, i + 0.26));
    const fadeOut = i === STEP_COUNT - 1 ? 0 : ease(segment(f, i + 0.84, i + 1));
    return fadeIn * (1 - fadeOut);
  });
}

/** The balance, in lumens, after everything up to and including the ledger. */
export function balanceAt(ledger: number): number {
  let b = OPENING_BALANCE;
  for (const m of MOVEMENTS) if (m.ledger <= ledger) b = m.after;
  return xlm(b);
}

/** The corners of the balance line's steps, from the opening to the closing balance. */
export function balancePoints(): [number, number][] {
  const pts: [number, number][] = [[OPENING_LEDGER, 0]];
  let before = xlm(OPENING_BALANCE);
  for (const m of MOVEMENTS) {
    pts.push([m.ledger, before]);
    before = xlm(m.after);
    pts.push([m.ledger, before]);
  }
  pts.push([PROVED_THROUGH, xlm(CLOSING_BALANCE)]);
  return pts;
}

// ------------------------------------------------------------------ axes

const MANTISSAS = [1, 2, 5] as const;

/** One level of tick marks: values at a spacing of 1, 2 or 5 times a power of ten. */
export interface Level {
  readonly key: number;
  readonly step: number;
  /** 0 to 1: how much of the grid line shows at this zoom, so a level fades in as the zoom reaches it and out as it passes. */
  readonly line: number;
  /** 0 to 1: the same for the number written at each mark (numbers need more room than lines). */
  readonly label: number;
  readonly values: number[];
}

const smooth = (x: number, a: number, b: number): number => ease(segment(x, a, b));

/**
 * The tick levels an axis carries for a range shown over `length` pixels, each fading with its
 * spacing, so zooming never makes marks pop: lines from about 22 pixels apart, numbers from about
 * 80, and a level lets go once its marks are far apart.
 */
export function levels(min: number, max: number, length: number): Level[] {
  const span = max - min;
  if (!(span > 0) || !(length > 0)) return [];
  const raw = (span / length) * 90;
  const base = Math.floor(Math.log10(raw) * 3);
  const out: Level[] = [];
  for (let k = base - 4; k <= base + 3; k++) {
    const e = Math.floor(k / 3);
    const m = MANTISSAS[((k % 3) + 3) % 3] as number;
    const step = m * 10 ** e;
    const px = (step / span) * length;
    const line = smooth(px, 18, 40) * (1 - smooth(px, 260, 520));
    const label = smooth(px, 76, 104) * (1 - smooth(px, 190, 280));
    if (line < 0.01) continue;
    const values: number[] = [];
    for (let v = Math.ceil(min / step); v <= Math.floor(max / step); v++) values.push(v * step);
    if (values.length > 60) continue;
    out.push({ key: k, step, line, label, values });
  }
  return out;
}

/** The decimals the finest numbered level of an axis needs: every number of the axis is written with the same count. */
export function decimalsFor(list: readonly Level[]): number {
  let decimals = 0;
  for (const l of list) {
    if (l.label < 0.02) continue;
    decimals = Math.max(decimals, Math.max(0, Math.min(7, -Math.floor(Math.log10(l.step) + 1e-9))));
  }
  return decimals;
}

/** A tick's value as text with the given decimals and thousands separated. */
export function tickText(value: number, decimals: number): string {
  const text = Math.abs(value).toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  return value < 0 ? `-${text}` : text;
}
