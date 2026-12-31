/**
 * The hero's one timeline: everything on the first screen is a function of one number, `p`, how far
 * through the pinned scroll the visitor is (0 at rest, 1 when the pin releases). Nothing here has a
 * clock, so the film runs backward exactly when the scroll does.
 *
 *   0.03 to 0.34  the headline's words leave one by one and the field of bytes breaks apart and flows
 *   0.30 to 0.68  the bytes stream from the cloud into the letters of the sentence they say
 *   0.60 to 0.70  the sentence, as text, takes over from the points that drew it
 *   0.70 to 0.96  the points leave the letters and gather into the card's rectangle
 *   0.84 to 0.98  the card, the real one, takes over from the points
 */

export const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));

/** How far through a stretch of the timeline `p` is, 0 before it and 1 after it. */
export const segment = (p: number, from: number, to: number): number =>
  clamp01((p - from) / (to - from));

/** Eases in and out with no kick at either end (the "smootherstep" of Perlin). */
export const ease = (t: number): number => clamp01(t * t * t * (t * (t * 6 - 15) + 10));

/** Eases out only: fast at first, settling. */
export const easeOut = (t: number): number => 1 - (1 - t) ** 3;

export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

export const PHASES = {
  copyOut: [0.03, 0.27],
  scatter: [0.03, 0.3],
  gather: [0.2, 0.66],
  sentenceIn: [0.6, 0.7],
  toCard: [0.7, 0.96],
  cardIn: [0.84, 0.98],
} as const;

/** The share of a unit's own stretch that a delay of 1 pushes its start back by. */
export const GATHER_SPREAD = 0.16;
export const CARD_SPREAD = 0.1;

/**
 * The pinned scroll's end holds the finished picture for a moment before the page moves on: this
 * share of the stage's height at the end of the track.
 */
export const HOLD = 0.3;

/**
 * Where a headline word is, `index` of `count`: lifted and faded out, each a little after the one
 * before, so the line comes apart word by word. `lift` is how far a word rises, in pixels.
 */
export function wordState(
  p: number,
  index: number,
  count: number,
  lift: number,
): { readonly y: number; readonly opacity: number } {
  const [a, b] = PHASES.copyOut;
  const width = (b - a) * 0.55;
  const start = a + ((b - a - width) * index) / Math.max(1, count - 1);
  const t = segment(p, start, start + width);
  return { y: -lift * ease(t), opacity: 1 - clamp01(t * 1.25) };
}

/** The text under the headline leaves with the first words. */
export function subState(
  p: number,
  lift: number,
): { readonly y: number; readonly opacity: number } {
  const t = segment(p, 0.03, 0.17);
  return { y: -lift * ease(t), opacity: 1 - clamp01(t * 1.2) };
}

/** The sentence as text: it appears over the points that drew it. */
export const sentenceOpacity = (p: number): number =>
  ease(segment(p, PHASES.sentenceIn[0], PHASES.sentenceIn[1]));

/** The card: its surface and text arrive as the points that gathered into its rectangle leave. */
export function cardState(
  p: number,
  rise: number,
): { readonly opacity: number; readonly y: number } {
  const t = ease(segment(p, PHASES.cardIn[0], PHASES.cardIn[1]));
  return { opacity: t, y: rise * (1 - t) };
}

/**
 * One point or character of the field: how far it is on each leg of its journey. `delay` and
 * `delay2` are its own, between 0 and 1, so the field arrives in waves and not as one sheet.
 */
export function unitProgress(
  p: number,
  delay: number,
  delay2: number,
): {
  readonly scatter: number;
  readonly gather: number;
  readonly card: number;
  readonly fade: number;
} {
  const gatherLen = PHASES.gather[1] - PHASES.gather[0] - GATHER_SPREAD;
  const g0 = PHASES.gather[0] + GATHER_SPREAD * delay;
  const cardLen = PHASES.toCard[1] - PHASES.toCard[0] - CARD_SPREAD;
  const c0 = PHASES.toCard[0] + CARD_SPREAD * delay2;
  return {
    scatter: ease(segment(p, PHASES.scatter[0], PHASES.scatter[1])),
    gather: ease(segment(p, g0, g0 + gatherLen)),
    card: ease(segment(p, c0, c0 + cardLen)),
    fade: segment(p, 0.88 + 0.06 * delay2, 0.99),
  };
}

/**
 * How far through the hero the page is, from the scroll position. `start` is the scroll at which the
 * stage pins, `pinned` the distance it stays pinned, and the last `HOLD` of the stage's height is the
 * finished picture holding still.
 */
export function progressOf(
  scrollY: number,
  start: number,
  pinned: number,
  stageHeight: number,
): number {
  const run = Math.max(1, pinned - HOLD * stageHeight);
  return clamp01((scrollY - start) / run);
}

/**
 * The displayed progress follows the scroll position with a short, frame-rate independent glide,
 * so a wheel's steps and a finger's jitter come out as one smooth motion that still ends exactly
 * where the scroll is.
 */
export function follow(shown: number, target: number, dtMs: number, tauMs = 90): number {
  const next = shown + (target - shown) * (1 - Math.exp(-dtMs / tauMs));
  return Math.abs(target - next) < 0.0004 ? target : next;
}
