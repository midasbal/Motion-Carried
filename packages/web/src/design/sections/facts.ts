/**
 * What the sections of the first page say about the reference treasury, each figure copied from
 * the recorded audit pack the page already ships (`public/reference/audit-pack.json`) or from the
 * reference payout's bytes the film uses (`../hero/bytes.ts`). `facts.test.ts` reads the pack and
 * fails if any figure here drifts from it, so a section can never show a number the record does not hold.
 */

import { DIGEST, HERO_PROPOSAL, HERO_SENTENCE } from "../hero/bytes.js";

export { DIGEST, HERO_PROPOSAL, HERO_SENTENCE };

export const TREASURY = "CC4LXGE6GHCE5SAHNKCLVZU6DVVNMLPTD6JJ37Q6U5CUXD5YQHOYPT4H";

/** Stroops (the seventh decimal of a lumen) as lumens, without losing a digit. */
export function lumens(stroops: bigint): string {
  const sign = stroops < 0n ? "-" : "";
  const abs = stroops < 0n ? -stroops : stroops;
  const whole = abs / 10_000_000n;
  const frac = String(abs % 10_000_000n)
    .padStart(7, "0")
    .replace(/0+$/, "");
  return `${sign}${whole.toLocaleString("en-US")}${frac === "" ? "" : `.${frac}`}`;
}

/** The first and last characters of an address, the way the rest of the app shortens one. */
export const shorten = (address: string, head = 8, tail = 5): string =>
  `${address.slice(0, head)}\u2026${address.slice(-tail)}`;

// ------------------------------------------------------------------ the life of the reference payout

/** The payout the film and the card use: "Q4 contractor payout", proposal 1 of the reference treasury. */
export const PAYOUT = {
  id: HERO_PROPOSAL,
  label: "Q4 contractor payout",
  sentence: HERO_SENTENCE,
  amount: "1.2345678",
  /** The rule that approved it (2 of 3 passkeys, a spending limit on XLM). */
  rule: 2,
  signatures: 2,
  /** The independent check's comparisons, all of which agree. */
  checks: 7,
  executedLedger: 6459654,
} as const;

/** The treasury's second payout: 1.5 of its WALK token, under rule 3, by the same two passkeys. */
export const WALK_PAYOUT = {
  label: "WALK payout",
  amount: "1.5 WALK",
  executedLedger: 6459674,
} as const;

/** One step of the payout's life, anchored to a ledger and a time the record holds. */
export interface Step {
  readonly id: "proposed" | "recomputed" | "approved" | "executed" | "books";
  readonly ledger: number;
  /** Unix seconds, when the record has one. */
  readonly at?: number;
}

export const OPENING_LEDGER = 6459625;
export const PROVED_THROUGH = 6459762;

export const STEPS: readonly Step[] = [
  // The proposal was opened with the treasury read at this ledger (its spending room was computed there).
  { id: "proposed", ledger: 6459638, at: 1798321857 },
  // The first signer's approval was seen at this ledger, after their device had recomputed what it signs.
  { id: "recomputed", ledger: 6459642, at: 1798321875 },
  // The second passkey made it ready (the record's "every chunk has the approvals it needs").
  { id: "approved", ledger: 6459646, at: 1798321895 },
  { id: "executed", ledger: PAYOUT.executedLedger, at: 1798321932 },
  { id: "books", ledger: PROVED_THROUGH },
];

// ------------------------------------------------------------------ the books

/** One line of the treasury's lumen books: a movement and the balance after it. */
export interface Movement {
  readonly ledger: number;
  /** Unix seconds the ledger closed. */
  readonly closedAt: number;
  readonly delta: bigint;
  readonly after: bigint;
  readonly what: string;
}

export const OPENING_BALANCE = 0n;

export const MOVEMENTS: readonly Movement[] = [
  {
    ledger: 6459635,
    closedAt: 1798321835,
    delta: 100000000000n,
    after: 100000000000n,
    what: "Funded",
  },
  {
    ledger: 6459654,
    closedAt: 1798321930,
    delta: -12345678n,
    after: 99987654322n,
    what: "Q4 contractor payout",
  },
  {
    ledger: 6459718,
    closedAt: 1798322250,
    delta: -10000000n,
    after: 99977654322n,
    what: "Standing order, rule 4",
  },
  {
    ledger: 6459738,
    closedAt: 1798322350,
    delta: -10000000n,
    after: 99967654322n,
    what: "Standing order, rule 4",
  },
];

export const CLOSING_BALANCE = 99967654322n;

/** What the chain itself reported at the ledger the books were closed at, and what the pack printed as the difference (the pack's own figures). */
export const CHAIN_BALANCE = 99967654322n;
export const BOOKS_DIFFERENCE = 0n;

/** All the money that came in and all that went out, added up from the movements. */
export const MONEY_IN = MOVEMENTS.reduce((sum, m) => (m.delta > 0n ? sum + m.delta : sum), 0n);
export const MONEY_OUT = MOVEMENTS.reduce((sum, m) => (m.delta < 0n ? sum - m.delta : sum), 0n);

/** The sentence the pack gives for the lumen books, word for word but for the RPC's address. */
export const BOOKS_PROOF =
  "The opening balance plus every movement through ledger 6459762 equals the balance the chain reported at ledger 6459762.";

// ------------------------------------------------------------------ the standing order

export const ORDER = {
  rule: 4,
  name: "rent",
  payee: "GCTG53X4F3SRPKWZAVOPJ4VBQ5AYZ3IDDCKRHCRJI6D4OI7WLOQLFBDO",
  amount: "1",
  asset: "XLM",
  everySeconds: 60,
  /** The payments the chain made under it, in the order they were made: the same two that are in the books above. */
  sent: [
    { ledger: 6459718, closedAt: 1798322250 },
    { ledger: 6459738, closedAt: 1798322350 },
  ],
  /** How many payments it allowed in all. */
  allowed: 2,
} as const;

// ------------------------------------------------------------------ the signers

export const APPROVERS = ["passkey a5560c6c", "passkey 90db11d3"] as const;
