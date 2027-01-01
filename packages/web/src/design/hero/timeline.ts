/**
 * The hero's one timeline: everything on the first screen is a function of one number, `p`, how far
 * through the pinned scroll the visitor is (0 at rest, 1 when the pin releases). Nothing here has a
 * clock, so the film runs backward exactly when the scroll does. It is five scenes, each eased in so
 * it can be read, each held before the next:
 *
 *   one    the bytes     0.00 to 0.16  the headline over the field of the payout's real bytes
 *   two    the decode    0.16 to 0.56  a push into the field, which breaks apart, then a pull back as
 *                                      the same points gather into the sentence the bytes say
 *   three  the lie       0.56 to 0.80  one field of the sentence flickers to a look-alike, the sentence
 *                                      is struck and REFUSED lands with the real refusal reason
 *   four   carried       0.80 to 0.91  the true sentence returns and CARRIED lands
 *   five   the check     0.91 to 1.00  the same points leave the sentence for the real card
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

/** Where each stretch of the film lies along the scroll. */
export const PHASES = {
  copyOut: [0.09, 0.22],
  scatter: [0.14, 0.32],
  push: [0.14, 0.3],
  pull: [0.34, 0.52],
  gather: [0.26, 0.5],
  sentenceIn: [0.525, 0.575],
  /** The points that drew the sentence fade away as the text takes over, and come back for the card. */
  dustOut: [0.535, 0.585],
  dustIn: [0.87, 0.9],
  toCard: [0.9, 0.98],
  cardIn: [0.935, 0.975],
  cardFade: [0.955, 0.995],
  /** The card straightens from the tilt it arrives in until it lies flat. */
  cardSettle: [0.935, 0.99],
} as const;

/** The share of a unit's own stretch that a delay of 1 pushes its start back by. */
export const GATHER_SPREAD = 0.14;
export const CARD_SPREAD = 0.05;

/**
 * The pinned scroll's end holds the finished picture for a moment before the page moves on: this
 * share of the stage's height at the end of the track.
 */
export const HOLD = 0.3;

/** How far the camera pushes into the field, as a scale added to 1. */
export const PUSH = 0.55;

/** The scale of the camera (the field's) at `p`: it pushes in, holds, then pulls back out. */
export const camera = (p: number): number =>
  1 +
  PUSH *
    (ease(segment(p, PHASES.push[0], PHASES.push[1])) -
      ease(segment(p, PHASES.pull[0], PHASES.pull[1])));

/** Whether the field has any point on screen at `p`: none between the sentence taking over and the card. */
export const fieldVisible = (p: number): boolean => p < PHASES.dustOut[1] || p > PHASES.dustIn[0];

/** The brightness of the field's points as a whole at `p`. */
export const fieldLevel = (p: number): number =>
  1 -
  ease(segment(p, PHASES.dustOut[0], PHASES.dustOut[1])) +
  ease(segment(p, PHASES.dustIn[0], PHASES.dustIn[1])) *
    (1 - ease(segment(p, PHASES.cardFade[0], PHASES.cardFade[1])));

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
  const t = segment(p, 0.07, 0.17);
  return { y: -lift * ease(t), opacity: 1 - clamp01(t * 1.2) };
}

/** The sentence as text: it appears as the points that drew it let go, pushed in a little and settling. */
export function sentenceState(
  p: number,
  leaves = false,
): { readonly opacity: number; readonly scale: number } {
  // Where the card needs the room, the sentence lets go of the page as the points lift from its letters.
  const out = leaves ? ease(segment(p, 0.865, 0.9)) : 0;
  const t = ease(segment(p, PHASES.sentenceIn[0], PHASES.sentenceIn[1])) * (1 - out);
  // At full size while the points that drew it are still on its letters, so the two line up exactly;
  // then a slow push while the lie is shown, eased back out when the true sentence returns.
  const push = ease(segment(p, 0.6, 0.78)) - ease(segment(p, 0.82, 0.9));
  return { opacity: t, scale: 1 + 0.03 * push };
}

/** The five chapter cards, each with the stretch it holds; they cross-fade at the joins. */
export const CHAPTERS = [
  [0, 0.15],
  [0.15, 0.55],
  [0.55, 0.82],
  [0.82, 0.91],
  [0.91, 1.01],
] as const;

/** How visible chapter `i`'s card is at `p`. */
export function chapterOpacity(p: number, i: number): number {
  const [a, b] = CHAPTERS[i] ?? [0, 0];
  const fade = 0.018;
  const into = i === 0 ? 1 : ease(segment(p, a - fade, a + fade));
  const out = i === CHAPTERS.length - 1 ? 1 : 1 - ease(segment(p, b - fade, b + fade));
  return into * out;
}

const FLICKER_ONE = [0, 1, 0, 1, 1, 0, 1] as const;
const FLICKER_TWO = [1, 0, 1, 0, 0] as const;

/** Whether the look-alike ending shows (1) or the true one (0): flickers across to it, and flickers back. */
export function lookalikeShown(p: number): 0 | 1 {
  if (p < 0.58) return 0;
  if (p < 0.66) return FLICKER_ONE[Math.floor(((p - 0.58) / 0.08) * FLICKER_ONE.length)] ?? 1;
  if (p < 0.81) return 1;
  if (p < 0.85) return FLICKER_TWO[Math.floor(((p - 0.81) / 0.04) * FLICKER_TWO.length)] ?? 0;
  return 0;
}

/** How much of the strike through the sentence is drawn: 0 to 1, drawn left to right, then taken back. */
export const strikeAmount = (p: number): number =>
  ease(segment(p, 0.67, 0.72)) * (1 - ease(segment(p, 0.8, 0.835)));

/** A stamp that lands (scale down onto the page, opacity up), holds, then leaves upward. */
export function stampState(
  p: number,
  land: readonly [number, number],
  leave: readonly [number, number],
): { readonly opacity: number; readonly scale: number; readonly y: number } {
  const t = easeOut(segment(p, land[0], land[1]));
  const out = ease(segment(p, leave[0], leave[1]));
  return { opacity: t * (1 - out), scale: 1.22 - 0.22 * t, y: -14 * out };
}

export const refusedStamp = (p: number) => stampState(p, [0.7, 0.745], [0.8, 0.84]);
export const carriedStamp = (p: number) => stampState(p, [0.85, 0.89], [0.925, 0.955]);

/** The reason under the REFUSED stamp: it arrives a beat after the stamp and leaves with it. */
export const reasonOpacity = (p: number): number =>
  ease(segment(p, 0.74, 0.78)) * (1 - ease(segment(p, 0.8, 0.84)));

/** The small line that says the scenes three and four are an illustration: there while they are. */
export const captionOpacity = (p: number): number =>
  ease(segment(p, 0.64, 0.7)) * (1 - ease(segment(p, 0.9, 0.94)));

/** The "Skip the film" link: there from the start, gone once the card is arriving. */
export const skipOpacity = (p: number): number => 1 - ease(segment(p, 0.88, 0.94));

/**
 * The card: its surface arrives as the points that gathered into its outline leave. `rows` is how
 * far its record is written (0 to 1), and `settle` how far it still lies tilted in the scene (1 as
 * it arrives, 0 once it lies flat); both are functions of `p` alone, so the film runs backwards
 * exactly.
 */
export function cardState(
  p: number,
  rise: number,
): {
  readonly opacity: number;
  readonly y: number;
  readonly rows: number;
  readonly settle: number;
} {
  const t = ease(segment(p, PHASES.cardIn[0], PHASES.cardIn[1]));
  return {
    opacity: t,
    y: rise * (1 - t),
    rows: segment(p, 0.955, 1),
    settle: 1 - ease(segment(p, PHASES.cardSettle[0], PHASES.cardSettle[1])),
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
export function follow(shown: number, target: number, dtMs: number, tauMs = 110): number {
  const next = shown + (target - shown) * (1 - Math.exp(-dtMs / tauMs));
  return Math.abs(target - next) < 0.0004 ? target : next;
}
