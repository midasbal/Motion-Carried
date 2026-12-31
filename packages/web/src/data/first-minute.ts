import {
  PoolError,
  type PoolProposal,
  type Proposal,
  plain,
  recomputedSummary,
} from "@motion-carried/core";
import { DidNotAnswer, withDeadline } from "./deadline.js";
import type { AppEnv } from "./env.js";
import type { IndependentResult } from "./independent.js";
import { REFERENCE_PAYOUT_PROPOSAL, smartPacksCheckable } from "./reference.js";
import { failureText } from "./text.js";

/** How long the pool has to answer the card's read before the card says it did not. */
export const CARD_POOL_SECONDS = 10;

/**
 * How the landing's recompute card ended. Only `done` may be shown as success, and only when the
 * proposal was recomputed here, the second check agreed on every comparison and the pool's answer
 * was compared with the chain.
 */
export type CardOutcome =
  | { readonly kind: "done"; readonly text: string; readonly record: CardRecord }
  | { readonly kind: "pool-silent"; readonly text: string }
  | { readonly kind: "pool-lacks"; readonly text: string }
  | { readonly kind: "chain-unread"; readonly text: string; readonly record: CardRecord }
  | { readonly kind: "problem"; readonly text: string };

/**
 * What a card that recomputed the payout can say row by row: the values are the ones the recompute
 * produced, and `chain` says what the comparison with the chain found (nothing is said of it when
 * the chain was not read).
 */
export interface CardRecord {
  readonly proposalId: string;
  /** The digests each signer approves, one per chunk. */
  readonly digests: readonly string[];
  readonly signatures: number;
  /** How many comparisons the independent check made, all of which agreed. */
  readonly checks: number;
  readonly chain:
    | { readonly kind: "on-chain"; readonly ledgers: readonly number[] }
    | { readonly kind: "not-run" }
    | { readonly kind: "unread"; readonly why: string };
}

function recordOf(p: Proposal, checks: number, chain: CardRecord["chain"]): CardRecord {
  return {
    proposalId: p.id,
    digests: p.chunks.flatMap((c) => ("digest" in c.signable ? [c.signable.digest] : [])),
    signatures: p.approvals.length,
    checks,
    chain,
  };
}

/**
 * Whether the smart reference packs' chain checks can still be made: the oldest ledger the RPC
 * reports is compared with the ledger the treasury was created in. Undefined when the RPC could
 * not say (the pair then stays out of the way, with the other record).
 */
export async function smartPairCheckable(
  rpc: { getHealth(): Promise<{ oldestLedger?: number }> } | undefined,
): Promise<boolean | undefined> {
  if (rpc === undefined) return undefined;
  try {
    const health = await withDeadline("the Soroban RPC", () => rpc.getHealth(), 10_000);
    return typeof health.oldestLedger === "number"
      ? smartPacksCheckable(health.oldestLedger)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The card's waiting line: said at once, before anything is read. */
export const CARD_WAITING =
  "Reading the reference payout from the pool, then recomputing it on this device. Nothing on this page waits for it.";

/** What the card reads and runs, narrowed to the two things it needs (the page gives it the app's own). */
export interface CardReads {
  /** The proposal from the pool, verified by the pool client; `check` also compares its executed chunks with the chain. */
  readonly fetch: (id: string, check: boolean) => Promise<PoolProposal>;
  readonly independent: (p: Proposal) => Promise<IndependentResult>;
}

/** The reads of an app: the pool client of the proposal page and the browser's second check. */
export const cardReadsOf = (app: AppEnv): CardReads => ({
  fetch: (id, check) => app.client(check).fetch(id),
  independent: (p) => app.independent(p),
});

const poolSilent = (): CardOutcome => ({
  kind: "pool-silent",
  text: `The pool did not answer within ${CARD_POOL_SECONDS} seconds, so nothing was recomputed and this card shows nothing it did not check. Try again, or read the reference payout yourself on its proposal page.`,
});

/**
 * Read the reference payout from the pool, recompute it here and run the independent check on it,
 * then compare the pool's answer with the chain, and say exactly which of these happened. Never
 * throws; never says it worked unless every part did.
 */
export async function readReferenceCard(
  reads: CardReads,
  id: string = REFERENCE_PAYOUT_PROPOSAL,
  limitMs: number = CARD_POOL_SECONDS * 1000,
): Promise<CardOutcome> {
  let held: PoolProposal;
  try {
    // The pool's own answer, verified from its raw bytes by the client (the proposal id, every chunk's digest, every signature).
    held = await withDeadline("the pool", () => reads.fetch(id, false), limitMs);
  } catch (e) {
    if (e instanceof DidNotAnswer) return poolSilent();
    if (e instanceof PoolError && e.code === "chain_unavailable") return poolSilent();
    if (e instanceof PoolError && e.code === "not_found") {
      return {
        kind: "pool-lacks",
        text: "This pool does not hold the reference payout: it lives in the hosted pool, so nothing was recomputed here. Open it on the hosted site to watch it recomputed.",
      };
    }
    return {
      kind: "problem",
      text: `The pool's answer was refused, so nothing is shown as recomputed: ${failureText(e)}`,
    };
  }
  const p = held.proposal;
  const independent = await reads.independent(p);
  const { report } = independent;
  const agreed =
    report.available &&
    report.failed === 0 &&
    report.checks.length > 0 &&
    report.checks.every((c) => c.ok && !c.unread);
  if (!agreed) {
    return {
      kind: "problem",
      text: `Recomputed on this device from the bytes the pool sent, but the independent check did not agree on every comparison, so this is not shown as checked. ${independent.text}`,
    };
  }
  const n = report.checks.length;
  const here = `Recomputed on this device just now, from the bytes the pool sent: ${recomputedSummary(p)}. The independent check (a second implementation in Rust, run here as WebAssembly) agrees on ${n} of ${n} comparisons.`;
  // The chain is a separate question, asked separately: the pool's word is compared with what the network shows.
  let chain: PoolProposal;
  try {
    chain = await withDeadline("the chain", () => reads.fetch(id, true), limitMs);
  } catch (e) {
    const why = `The chain was not asked successfully, so the pool's answer was not compared with it: ${failureText(e)}`;
    return {
      kind: "chain-unread",
      text: `${here} ${why}`,
      record: recordOf(p, n, { kind: "unread", why }),
    };
  }
  const unverified = chain.unverified ?? [];
  if (unverified.length > 0) {
    const why = `The pool's answer could not be compared with the chain: ${unverified
      .map((u) => plain(u.reason))
      .join(" ")}`;
    return {
      kind: "chain-unread",
      text: `${here} ${why}`,
      record: recordOf(p, n, { kind: "unread", why }),
    };
  }
  const ran = chain.proposal.chunks.filter((c) => c.state === "executed" && c.ledger !== undefined);
  const where =
    ran.length === 0
      ? "the proposal has not run yet, so there was no payment to compare"
      : `the payment is on the chain, in ledger ${ran.map((c) => c.ledger).join(", ")}`;
  return {
    kind: "done",
    text: `${here} The pool's answer was also compared with the chain: ${where}.`,
    record: recordOf(
      p,
      n,
      ran.length === 0
        ? { kind: "not-run" }
        : {
            kind: "on-chain",
            ledgers: ran.flatMap((c) => (c.ledger === undefined ? [] : [c.ledger])),
          },
    ),
  };
}
