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
  collecting: ["ready", "expired", "invalidated"],
  ready: ["collecting", "executing", "expired", "invalidated"],
  executing: ["executing", "executed", "partially-executed", "refused"],
  "partially-executed": ["executing", "executed"],
  executed: [],
  expired: [],
  invalidated: [],
  refused: [],
};

/** Allowed moves of one chunk. `executed` has none: a chunk is never run twice. */
export const CHUNK_TRANSITIONS: Readonly<Record<ChunkState, readonly ChunkState[]>> = {
  pending: ["submitted", "failed"],
  submitted: ["executed", "failed", "pending"],
  executed: [],
  failed: ["submitted"],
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
): Proposal {
  if (!TRANSITIONS[p.status].includes(to)) {
    throw new TransitionRefused(`A proposal that is ${p.status} cannot become ${to} (${event})`);
  }
  const entry: HistoryEntry = { at: now, from: p.status, to, event, note };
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

/** The creator cancels a proposal that has not paid anything. */
export function cancelProposal(p: Proposal, reason: string, now: number): Proposal {
  if (chunksExecuted(p) > 0) {
    throw new TransitionRefused("A proposal that has already paid something cannot be cancelled");
  }
  return transition(p, "invalidated", "cancel", reason, now);
}

/**
 * Fold a revalidation into the proposal: record approvals that stopped counting (so a later
 * return is shown as revived) and move the status. Once a chunk has executed the status can only
 * go to executing, partially-executed or executed, never to expired or invalidated.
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
  const inFlight = p.chunks.some((c) => c.state === "submitted");
  if (inFlight) return next;
  if (executed) {
    if (p.status === "executing" && !rv.ready && !rv.held) {
      const why = rv.invalid
        ? "the remaining chunks can no longer run as approved"
        : rv.expired
          ? "the remaining chunks expired"
          : "the remaining chunks are not approved enough right now";
      next = transition(next, "partially-executed", "revalidate", `Stopped: ${why}`, now);
    } else if (p.status === "partially-executed" && rv.ready) {
      // Stays partially-executed until the next chunk is actually sent.
    }
    return next;
  }
  if (rv.invalid)
    return transition(
      next,
      "invalidated",
      "revalidate",
      "A chunk can no longer run as approved",
      now,
    );
  if (rv.expired) return transition(next, "expired", "revalidate", "The proposal expired", now);
  if (p.status === "collecting" && rv.ready)
    return transition(next, "ready", "revalidate", "Every chunk has the approvals it needs", now);
  if (p.status === "ready" && !rv.ready && !rv.held) {
    return transition(next, "collecting", "revalidate", "An approval stopped counting", now);
  }
  return next;
}

/**
 * Mark a chunk as sent. The transaction hash is recorded first so a crash after sending
 * can be reconciled and the chunk is never sent twice.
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

/** Record how a sent chunk ended and move the proposal status accordingly. */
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
    const { failure: _f, ...clean } = done;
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
  let next = replaceChunk(p, index, failed);
  if (next.status === "ready") {
    // The chain refused before anything moved: record the refusal on the way through executing.
    next = transition(
      next,
      "executing",
      "begin-chunk",
      `Chunk ${index + 1} was refused before sending`,
      now,
    );
  }
  const executed = chunksExecuted(next) > 0;
  if (next.status === "partially-executed") {
    return {
      ...next,
      history: [
        ...next.history,
        {
          at: now,
          from: next.status,
          to: next.status,
          event: "settle-chunk",
          note: `Chunk ${index + 1} of ${p.chunks.length} was refused: ${outcome.reason}`,
        },
      ],
    };
  }
  return transition(
    next,
    executed ? "partially-executed" : "refused",
    "settle-chunk",
    `Chunk ${index + 1} of ${p.chunks.length} was refused: ${outcome.reason}`,
    now,
  );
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
  const next = replaceChunk(p, index, rest);
  // Back to a state from which the proposal can be tried again.
  return {
    ...next,
    history: [
      ...next.history,
      {
        at: now,
        from: next.status,
        to: next.status,
        event: "release-chunk",
        note: `Chunk ${index + 1} never reached the chain and was released`,
      },
    ],
  };
}

/** Whether the next chunk to run exists and is allowed to be sent now. */
export function nextChunk(p: Proposal): ChunkRecord | undefined {
  const next = p.chunks.find((c) => c.state !== "executed");
  if (!next) return undefined;
  return next.state === "submitted" ? undefined : next;
}
