import {
  type ChunkRecord,
  type ChunkState,
  chunksExecuted,
  type HistoryEntry,
  type Proposal,
  type ProposalStatus,
  TERMINAL,
} from "./model.js";
import type { Revalidation } from "./revalidate.js";

/**
 * Allowed moves of the proposal status. Anything not listed is refused, so a caller
 * cannot, for example, reopen an executed proposal or expire one that has paid something.
 */
export const TRANSITIONS: Readonly<Record<ProposalStatus, readonly ProposalStatus[]>> = {
  draft: ["collecting", "expired", "invalidated"],
  // A chain-verified execution can arrive for a proposal the pool still shows as collecting
  // (approvals gathered elsewhere) or as expired or cancelled (approvals are bearer
  // authorizations: cancelling does not unsign). The chain is the truth, so the record follows it.
  collecting: ["ready", "executing", "executed", "expired", "invalidated"],
  ready: ["collecting", "executing", "executed", "expired", "invalidated"],
  executing: ["ready", "executing", "executed", "partially-executed"],
  "partially-executed": ["executing", "executed"],
  executed: [],
  expired: ["executing", "executed"],
  invalidated: ["executing", "executed"],
};

/** Allowed moves of one chunk. `executed` has none: a chunk is never recorded as run twice. States are described at `ChunkState`. */
export const CHUNK_TRANSITIONS: Readonly<Record<ChunkState, readonly ChunkState[]>> = {
  pending: ["submitted", "executed", "consumed"],
  submitted: ["executed", "failed", "pending", "consumed"],
  executed: [],
  // A smart chunk that failed can be tried again: a failed Soroban transaction leaves its authorization
  // unused. A classic chunk that landed and failed has used its sequence number, so a new attempt
  // is refused by revalidation (sequence-moved) and the proposal ends there.
  failed: ["submitted", "executed", "consumed"],
  consumed: ["executed"],
};

export class TransitionRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransitionRefused";
  }
}

/** Move the status along an allowed edge and write a history line. */
export function transition(
  p: Proposal,
  to: ProposalStatus,
  event: string,
  note: string,
  now: number,
  code?: string,
): Proposal {
  if (!TRANSITIONS[p.status].includes(to)) {
    throw new TransitionRefused(`A proposal that is ${p.status} cannot become ${to} (${event})`);
  }
  const entry: HistoryEntry = {
    at: now,
    from: p.status,
    to,
    event,
    note,
    ...(code ? { code } : {}),
  };
  return { ...p, status: to, history: [...p.history, entry] };
}

function replaceChunk(p: Proposal, index: number, next: ChunkRecord): Proposal {
  return { ...p, chunks: p.chunks.map((c) => (c.index === index ? next : c)) };
}

function moveChunk(c: ChunkRecord, to: ChunkState): ChunkRecord {
  if (!CHUNK_TRANSITIONS[c.state].includes(to)) {
    throw new TransitionRefused(`Chunk ${c.index + 1} is ${c.state} and cannot become ${to}`);
  }
  return { ...c, state: to };
}

/** The creator releases a draft for approvals. */
export function openProposal(p: Proposal, now: number): Proposal {
  return transition(p, "collecting", "open", "Opened for approvals", now);
}

/**
 * Cancel a proposal that has not paid anything. This ends the record, it does not unsign: approvals
 * that were shared stay valid until the proposal's expiry, and a verified execution is still recorded.
 */
export function cancelProposal(p: Proposal, reason: string, now: number): Proposal {
  if (chunksExecuted(p) > 0) {
    throw new TransitionRefused("A proposal that has already paid something cannot be cancelled");
  }
  if (p.chunks.some((c) => c.state === "submitted" || c.state === "consumed")) {
    throw new TransitionRefused(
      "A chunk of this proposal was sent or its authorization was used, so it cannot be cancelled until that is resolved",
    );
  }
  return transition(p, "invalidated", "cancel", reason, now, "cancelled");
}

/**
 * Remove every approval one signer gave from the record. It takes the approvals out of this record
 * only: a copy someone already holds is still a valid authorization until the proposal expires.
 */
export function withdrawApprovals(p: Proposal, signer: string, now: number): Proposal {
  if (!p.approvals.some((a) => a.signer === signer)) {
    throw new TransitionRefused("This signer has no approval on the proposal");
  }
  if (p.chunks.some((c) => c.state !== "pending")) {
    throw new TransitionRefused(
      "Part of this proposal has been paid or is in flight, so approvals can no longer be withdrawn",
    );
  }
  const next: Proposal = { ...p, approvals: p.approvals.filter((a) => a.signer !== signer) };
  return {
    ...next,
    history: [
      ...p.history,
      {
        at: now,
        from: p.status,
        to: p.status,
        event: "withdraw",
        note: "An approval was withdrawn",
      },
    ],
  };
}

/** The code of the first permanent finding that makes a proposal invalid, or a general one. */
function blockCode(rv: Revalidation): string {
  for (const f of [...rv.chunks.flatMap((c) => c.findings), ...rv.findings]) {
    if (f.permanent && f.severity === "block") return f.code;
  }
  return "cannot-run";
}

/**
 * Fold a revalidation into the proposal: record approvals that stopped counting (so a later
 * return is shown as revived) and move the status. Once a chunk has executed the status can only
 * go to executing, partially-executed or executed, never to expired or invalidated.
 *
 * Only a permanent block (a rule removed, the treasury's code replaced, a sequence number used)
 * invalidates a proposal. A rule that has ended, a spending limit that is used up and a time bound
 * not yet reached hold it: nothing is invalidated, the approvals are kept, and the next
 * revalidation after the cause clears (a renewal, a new period, the time) lifts the hold.
 */
export function applyRevalidation(p: Proposal, rv: Revalidation, now: number): Proposal {
  if (TERMINAL.includes(p.status) || p.status === "draft") return p;
  const lapsed = new Set<number>();
  for (const c of rv.chunks) for (const a of c.approvals) if (!a.counts) lapsed.add(a.record);
  let next: Proposal = {
    ...p,
    approvals: p.approvals.map((a, i) =>
      lapsed.has(i) && a.lapsedAt === undefined ? { ...a, lapsedAt: rv.at } : a,
    ),
  };
  const executed = chunksExecuted(p) > 0;
  // A sent transaction or a used authorization of unknown outcome freezes the status: nothing here
  // may expire or invalidate a proposal whose money may already have moved.
  const inFlight = p.chunks.some((c) => c.state === "submitted" || c.state === "consumed");
  if (inFlight) return next;
  if (executed) {
    if (p.status === "executing" && !rv.ready) {
      const why = rv.invalid
        ? "the remaining chunks can no longer run as approved"
        : rv.expired
          ? "the remaining chunks expired"
          : rv.held
            ? "the remaining chunks are held (a rule ended, a time bound is not reached or a spending limit is used up); approvals are kept"
            : "the remaining chunks are not approved enough right now";
      next = transition(
        next,
        "partially-executed",
        "revalidate",
        `Stopped: ${why}`,
        now,
        rv.invalid ? blockCode(rv) : rv.expired ? "expired" : rv.held ? "held" : "not-approved",
      );
    }
    // A partially executed proposal that is ready again stays partially-executed until the next chunk is sent.
    return next;
  }
  if (rv.invalid)
    return transition(
      next,
      "invalidated",
      "revalidate",
      "A chunk can no longer run as approved",
      now,
      blockCode(rv),
    );
  if (rv.expired)
    return transition(next, "expired", "revalidate", "The proposal expired", now, "expired");
  if (p.status === "collecting" && rv.ready)
    return transition(next, "ready", "revalidate", "Every chunk has the approvals it needs", now);
  if (p.status === "ready" && !rv.ready && !rv.held) {
    return transition(next, "collecting", "revalidate", "An approval stopped counting", now);
  }
  return next;
}

/**
 * Mark a chunk as sent. The transaction hash is recorded before sending, so a caller that stores
 * the proposal durably at this point can find the transaction again after a crash and settle the
 * chunk from the chain. The record does not prevent a second payment: that is the job of the
 * authorization's nonce (smart) and the transaction's sequence number (classic), which the network
 * spends once.
 */
export function beginChunk(
  p: Proposal,
  index: number,
  sent: { txHash: string; at: number; validUntil: number },
): Proposal {
  const chunk = p.chunks[index];
  if (!chunk) throw new TransitionRefused(`There is no chunk ${index + 1}`);
  if (!["ready", "executing", "partially-executed"].includes(p.status)) {
    throw new TransitionRefused(`A proposal that is ${p.status} cannot be executed`);
  }
  const earlier = p.chunks.slice(0, index);
  if (earlier.some((c) => c.state !== "executed")) {
    throw new TransitionRefused("Chunks run in order: an earlier chunk has not executed yet");
  }
  const { failure: _failure, ...rest } = moveChunk(chunk, "submitted");
  const submitted: ChunkRecord = {
    ...rest,
    txHash: sent.txHash,
    submittedAt: sent.at,
    validUntil: sent.validUntil,
  };
  let next = replaceChunk(p, index, submitted);
  next = transition(
    next,
    "executing",
    "begin-chunk",
    `Sent chunk ${index + 1} of ${p.chunks.length}: ${sent.txHash}`,
    sent.at,
  );
  return next;
}

export type ChunkOutcome =
  | { readonly ok: true; readonly txHash: string; readonly ledger: number }
  | { readonly ok: false; readonly reason: string; readonly txHash?: string };

const note = (p: Proposal, at: number, event: string, text: string): Proposal => ({
  ...p,
  history: [...p.history, { at, from: p.status, to: p.status, event, note: text }],
});

/** Where the status goes when nothing is in flight: back to ready, or partially-executed once something paid. */
function settleStatus(p: Proposal, at: number, event: string, text: string): Proposal {
  const target: ProposalStatus = chunksExecuted(p) > 0 ? "partially-executed" : "ready";
  if (p.status === target) return note(p, at, event, text);
  if (p.status === "executing") return transition(p, target, event, text, at);
  return note(p, at, event, text);
}

/**
 * Record how a chunk ended and move the proposal status accordingly.
 * - Success (the caller has read the transaction as successful on chain and checked it carries the
 *   chunk) is allowed from every state but executed, and also for proposals the record still shows as
 *   collecting, expired or cancelled: the chain is the truth.
 * - Failure keeps the reason and the hash. A failed smart chunk can be tried again (its authorization
 *   is unused); a classic one that landed has used its sequence number, so revalidation ends the
 *   proposal. The proposal goes back to ready (or stays partially executed) until then.
 */
export function settleChunk(
  p: Proposal,
  index: number,
  outcome: ChunkOutcome,
  now: number,
): Proposal {
  const chunk = p.chunks[index];
  if (!chunk) throw new TransitionRefused(`There is no chunk ${index + 1}`);
  if (outcome.ok) {
    const done: ChunkRecord = {
      ...moveChunk(chunk, "executed"),
      txHash: outcome.txHash,
      ledger: outcome.ledger,
    };
    const { failure: _f, submittedAt: _s, validUntil: _v, ...clean } = done;
    const next = replaceChunk(p, index, clean);
    const all = next.chunks.every((c) => c.state === "executed");
    return transition(
      next,
      all ? "executed" : "executing",
      "settle-chunk",
      `Chunk ${index + 1} of ${p.chunks.length} executed in ledger ${outcome.ledger}`,
      now,
    );
  }
  const failed: ChunkRecord = {
    ...moveChunk(chunk, "failed"),
    failure: outcome.reason,
    ...(outcome.txHash === undefined ? {} : { txHash: outcome.txHash }),
  };
  return settleStatus(
    replaceChunk(p, index, failed),
    now,
    "settle-chunk",
    `Chunk ${index + 1} of ${p.chunks.length} did not run: ${outcome.reason}`,
  );
}

/**
 * The chunk's authorization has been used on chain but no transaction is verified as the one that
 * ran it. The chunk is not shown as paid, no one may send it again, and a later verified
 * transaction (settleChunk) resolves it.
 */
export function markConsumed(p: Proposal, index: number, now: number): Proposal {
  const chunk = p.chunks[index];
  if (!chunk) throw new TransitionRefused(`There is no chunk ${index + 1}`);
  const { txHash: _t, submittedAt: _s, validUntil: _v, ...rest } = moveChunk(chunk, "consumed");
  const next = replaceChunk(p, index, rest);
  const text = `Chunk ${index + 1} was authorized on chain, but no transaction has been verified as the one that ran it. It is not counted as paid and must not be sent again; check the treasury's history.`;
  if (next.status === "ready" || next.status === "partially-executed") {
    return transition(next, "executing", "consumed", text, now);
  }
  return note(next, now, "consumed", text);
}

/**
 * A chunk whose transaction can no longer land and left no trace on the chain goes back to
 * pending. The caller proves that by passing the transaction's own deadline.
 */
export function releaseChunk(
  p: Proposal,
  index: number,
  now: number,
  /** True when the network itself refused the transaction before accepting it. */
  neverAccepted = false,
): Proposal {
  const chunk = p.chunks[index];
  if (chunk?.state !== "submitted")
    throw new TransitionRefused("Only a sent chunk can be released");
  if (!neverAccepted && (chunk.validUntil === undefined || now <= chunk.validUntil)) {
    throw new TransitionRefused(
      "The transaction could still land; wait for its deadline before releasing it",
    );
  }
  const { txHash: _t, submittedAt: _s, validUntil: _v, ...rest } = moveChunk(chunk, "pending");
  return settleStatus(
    replaceChunk(p, index, rest),
    now,
    "release-chunk",
    `Chunk ${index + 1} never reached the chain and was released`,
  );
}

/**
 * Put a chunk back into the sent state from the executor's own durable record (made by
 * `beginChunk` before the transaction was sent), so it can be settled from the chain. Allowed for
 * a chunk that is pending, failed, or consumed (the pool saw its authorization used and has no
 * transaction yet); the chunk must not have run.
 */
export function resumeSent(
  p: Proposal,
  index: number,
  sent: { txHash: string; at: number; validUntil: number },
): Proposal {
  const chunk = p.chunks[index];
  if (!chunk) throw new TransitionRefused(`There is no chunk ${index + 1}`);
  if (chunk.state === "executed" || chunk.state === "submitted") {
    throw new TransitionRefused(`Chunk ${index + 1} is ${chunk.state}; there is nothing to resume`);
  }
  if (p.chunks.slice(0, index).some((c) => c.state !== "executed")) {
    throw new TransitionRefused("Chunks run in order: an earlier chunk has not executed yet");
  }
  const { failure: _failure, ...rest } = chunk;
  const next = replaceChunk(p, index, {
    ...rest,
    state: "submitted",
    txHash: sent.txHash,
    submittedAt: sent.at,
    validUntil: sent.validUntil,
  });
  return p.status === "executing"
    ? next
    : transition(
        next,
        "executing",
        "resume-chunk",
        `Chunk ${index + 1} was sent earlier from this machine: ${sent.txHash}`,
        sent.at,
      );
}

/**
 * Replace the recorded transaction of a chunk that is already marked as sent, after the network
 * refused the first attempt (a stale sequence number). The first transaction never entered the
 * network, so nothing else can be pending for this chunk.
 */
export function rehashChunk(
  p: Proposal,
  index: number,
  sent: { txHash: string; at: number; validUntil: number },
): Proposal {
  const chunk = p.chunks[index];
  if (chunk?.state !== "submitted") throw new TransitionRefused("Only a sent chunk can be re-sent");
  const next = replaceChunk(p, index, {
    ...chunk,
    txHash: sent.txHash,
    submittedAt: sent.at,
    validUntil: sent.validUntil,
  });
  return note(next, sent.at, "resend-chunk", `Chunk ${index + 1} was sent again: ${sent.txHash}`);
}

/** Whether the next chunk to run exists and is allowed to be sent now. */
export function nextChunk(p: Proposal): ChunkRecord | undefined {
  const next = p.chunks.find((c) => c.state !== "executed");
  if (!next) return undefined;
  return next.state === "submitted" || next.state === "consumed" ? undefined : next;
}

/**
 * A proposal's status in the words every page and command uses. A cancelled proposal is
 * `invalidated` in the pool's record; it is said as "invalidated (cancelled)" so nobody has to look
 * in the history to learn that a person ended it.
 */
export function statusWords(p: {
  readonly status: string;
  readonly history?: readonly { readonly to: string; readonly code?: string }[];
}): string {
  if (p.status !== "invalidated") return p.status;
  const ending = [...(p.history ?? [])].reverse().find((h) => h.to === "invalidated");
  return ending?.code === "cancelled" ? "invalidated (cancelled)" : p.status;
}
