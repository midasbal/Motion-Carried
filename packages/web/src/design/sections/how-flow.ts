/**
 * The maths and the figures behind "How it works". One proposal, the reference payout, is drawn as a
 * single card that gains one visible change at each of five steps; this file says which changes are
 * showing at a given position of the pinned scroll, and holds every figure the card shows, each copied
 * from the recorded facts (`facts.ts`, which `facts.test.ts` checks against the audit pack). Everything
 * here is a pure function of the position, so the card runs backwards exactly on the way up.
 */

import {
  APPROVERS,
  CLOSING_BALANCE,
  DIGEST,
  HERO_PROPOSAL,
  lumens,
  MOVEMENTS,
  OPENING_BALANCE,
  PAYOUT,
  PROVED_THROUGH,
  STEPS,
} from "./facts.js";
import { clamp01, ease, segment } from "./frame.js";

export const STEP_COUNT = STEPS.length;

/** How many passkeys the reference treasury has; its rule 2 asks for two of them. */
export const SIGNER_COUNT = 3;

/** Which step the position is in and how far into it. */
export function stepAt(p: number): { index: number; local: number } {
  const f = clamp01(p) * STEP_COUNT;
  const index = Math.min(STEP_COUNT - 1, Math.floor(f));
  return { index, local: f - index };
}

/**
 * How visible the words of each step are: they fade in as the step begins, hold, and fade out as the
 * next begins. The last step stays to the end.
 */
export function weights(p: number): number[] {
  const f = clamp01(p) * STEP_COUNT;
  return Array.from({ length: STEP_COUNT }, (_, i) => {
    const fadeIn = i === 0 ? 1 : ease(segment(f, i, i + 0.26));
    const fadeOut = i === STEP_COUNT - 1 ? 0 : ease(segment(f, i + 0.84, i + 1));
    return fadeIn * (1 - fadeOut);
  });
}

/** The parts of the card that arrive after the first, in the order they arrive. */
export const LAYERS = [
  "rebuilt",
  "approvalA",
  "approvalB",
  "executed",
  "balance",
  "books",
] as const;
export type Layer = (typeof LAYERS)[number];

/**
 * When each part arrives (`from` to `to`, in steps from the start) and when it goes quiet because the
 * next step has begun (`quiet`, absent for the last part, which stays as it is).
 */
const SPANS: Record<Layer, { from: number; to: number; quiet?: readonly [number, number] }> = {
  rebuilt: { from: 1, to: 1.4, quiet: [2, 2.35] },
  approvalA: { from: 2, to: 2.3, quiet: [3, 3.35] },
  approvalB: { from: 2.35, to: 2.7, quiet: [3, 3.35] },
  executed: { from: 3, to: 3.35, quiet: [4, 4.35] },
  balance: { from: 3.25, to: 3.6, quiet: [4, 4.35] },
  books: { from: 4, to: 4.4 },
};

export interface LayerState {
  /** 0 not there yet, 1 in place. */
  readonly on: number;
  /** 0 as it arrived, 1 quiet, once a later step has begun. */
  readonly age: number;
}

export function layers(p: number): Record<Layer, LayerState> {
  const f = clamp01(p) * STEP_COUNT;
  const out = {} as Record<Layer, LayerState>;
  for (const name of LAYERS) {
    const s = SPANS[name];
    out[name] = {
      on: ease(segment(f, s.from, s.to)),
      age: s.quiet ? ease(segment(f, s.quiet[0], s.quiet[1])) : 0,
    };
  }
  return out;
}

/** The first position at which a part has fully arrived, as a fraction of the pinned scroll. */
export const arrivesAt = (name: Layer): number => SPANS[name].to / STEP_COUNT;

// ------------------------------------------------------------------ what the card says

const sum = (list: readonly { readonly delta: bigint }[]): bigint =>
  list.reduce((total, m) => total + m.delta, 0n);

const payout = MOVEMENTS.find((m) => m.ledger === PAYOUT.executedLedger);
const funded = MOVEMENTS[0];
if (!payout || !funded) throw new Error("the recorded books lack the reference payout");

/** Every figure on the card. Each one is the record's; none is computed for show. */
export const FLOW = {
  sentence: PAYOUT.sentence,
  label: PAYOUT.label,
  rule: PAYOUT.rule,
  needed: PAYOUT.signatures,
  signers: SIGNER_COUNT,
  id: HERO_PROPOSAL,
  digest: DIGEST,
  /** The two passkeys that approved, and the ledger each approval was first seen in. */
  approvals: APPROVERS.map((who, i) => ({ who, ledger: STEPS[i + 1]?.ledger ?? 0 })),
  proposedLedger: STEPS[0]?.ledger ?? 0,
  executedLedger: PAYOUT.executedLedger,
  /** The treasury's balance before the payout and after it, in lumens, and what left. */
  balanceBefore: lumens(funded.after),
  balanceAfter: lumens(payout.after),
  amount: lumens(-payout.delta),
  /** The books at the end: opening, what the movements add up to, what the chain reports, the gap. */
  books: {
    opening: lumens(OPENING_BALANCE),
    movements: MOVEMENTS.length,
    net: lumens(OPENING_BALANCE + sum(MOVEMENTS)),
    chain: lumens(CLOSING_BALANCE),
    difference: lumens(OPENING_BALANCE + sum(MOVEMENTS) - CLOSING_BALANCE),
    throughLedger: PROVED_THROUGH,
  },
} as const;
