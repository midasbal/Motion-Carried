import { CARD_WAITING, type CardOutcome, type CardRecord } from "../../data/first-minute.js";

/** A long hex value kept to its two ends, which is how the rest of the app shows ids. */
export const short = (hex: string): string =>
  hex.length > 20 ? `${hex.slice(0, 8)}\u2026${hex.slice(-6)}` : hex;

export type FaceState = "waiting" | "done" | "silent" | "lacks" | "chain" | "problem";

/** How the status words at the head of the card are coloured. */
export type Tone = "muted" | "ok" | "warn" | "bad";

/**
 * One thing the recompute settled, as the card writes it on its form. `value` is blank until the
 * recompute really produced it: a card that has not checked something leaves its line empty.
 */
export interface Fact {
  readonly id: "proposal" | "digest" | "signatures" | "chain";
  readonly label: string;
  readonly value?: string;
  /** The whole value when `value` shows only its ends. */
  readonly full?: string;
}

/** Everything a card design needs, taken from what the recompute produced and nothing else. */
export interface CardFace {
  readonly state: FaceState;
  /** The words at the head: what became of the check, in the card's own voice. */
  readonly status: string;
  readonly tone: Tone;
  readonly facts: readonly Fact[];
  /** The independent check's result, only when it ran and agreed on every comparison. */
  readonly figure?: { readonly agree: number; readonly of: number };
  /** The honest sentence of the state, whole. The page's claims read it; a design shows it when there is no record. */
  readonly text: string;
  /** What the card has to show beyond the sentence: the record that was recomputed, when there is one. */
  readonly record?: CardRecord;
  /** The recompute ran and the payment was compared with the chain: the only state that is closed with a mark of success. */
  readonly closed: boolean;
  /** The word the record closes on (only with `closed`, or a recompute that did not reach the chain). */
  readonly closing?: "Carried" | "Recomputed";
  /** Whether the pool or the chain can be asked again. */
  readonly retry: boolean;
  /** Why the chain was not read, when it was not. */
  readonly why?: string;
}

const BLANK: readonly Fact[] = [
  { id: "proposal", label: "Proposal id" },
  { id: "digest", label: "Digest signed" },
  { id: "signatures", label: "Signatures" },
  { id: "chain", label: "On the chain" },
];

function factsOf(record: CardRecord): readonly Fact[] {
  const digest = record.digests[0];
  const chunks = record.digests.length;
  const chain: Fact =
    record.chain.kind === "on-chain"
      ? { id: "chain", label: "On the chain", value: `ledger ${record.chain.ledgers.join(", ")}` }
      : record.chain.kind === "not-run"
        ? { id: "chain", label: "On the chain", value: "not run yet" }
        : { id: "chain", label: "On the chain" };
  return [
    {
      id: "proposal",
      label: "Proposal id",
      value: short(record.proposalId),
      full: record.proposalId,
    },
    chunks === 1 && digest !== undefined
      ? { id: "digest", label: "Digest signed", value: short(digest), full: digest }
      : { id: "digest", label: "Digests signed", value: `${chunks} digests` },
    {
      id: "signatures",
      label: "Signatures",
      value: `${record.signatures} ${record.signatures === 1 ? "signature" : "signatures"}`,
    },
    chain,
  ];
}

/** The face of the card for what has happened so far: nothing is claimed that was not checked. */
export function faceOf(card: CardOutcome | undefined): CardFace {
  if (card === undefined) {
    return {
      state: "waiting",
      status: "Reading",
      tone: "muted",
      facts: BLANK,
      text: CARD_WAITING,
      closed: false,
      retry: false,
    };
  }
  switch (card.kind) {
    case "done": {
      const onChain = card.record.chain.kind === "on-chain";
      return {
        state: "done",
        status: "Recomputed here",
        tone: "ok",
        facts: factsOf(card.record),
        figure: { agree: card.record.checks, of: card.record.checks },
        text: card.text,
        record: card.record,
        closed: true,
        closing: onChain ? "Carried" : "Recomputed",
        retry: false,
      };
    }
    case "chain-unread":
      return {
        state: "chain",
        status: "Chain not read",
        tone: "warn",
        facts: factsOf(card.record),
        figure: { agree: card.record.checks, of: card.record.checks },
        text: card.text,
        record: card.record,
        closed: false,
        closing: "Recomputed",
        retry: true,
        ...(card.record.chain.kind === "unread" ? { why: card.record.chain.why } : {}),
      };
    case "pool-silent":
      return {
        state: "silent",
        status: "No answer",
        tone: "warn",
        facts: BLANK,
        text: card.text,
        closed: false,
        retry: true,
      };
    case "pool-lacks":
      return {
        state: "lacks",
        status: "Not held here",
        tone: "warn",
        facts: BLANK,
        text: card.text,
        closed: false,
        retry: false,
      };
    case "problem":
      return {
        state: "problem",
        status: "Not checked",
        tone: "bad",
        facts: BLANK,
        text: card.text,
        closed: false,
        retry: false,
      };
  }
}
