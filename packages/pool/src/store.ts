import type { NetworkName, Proposal, ProposalStatus, ProposerProof } from "@motion-carried/core";
import { OPEN_STATUSES } from "@motion-carried/core";

export interface StoredProposal {
  readonly proposal: Proposal;
  readonly proof: ProposerProof;
  /** Rises on every change. */
  readonly version: number;
  /** Unix seconds of the last change. */
  readonly updatedAt: number;
}

export interface ListCursor {
  readonly createdAt: number;
  readonly id: string;
}

export interface ListQuery {
  readonly network: NetworkName;
  readonly treasury: string;
  readonly statuses?: readonly ProposalStatus[];
  readonly limit: number;
  readonly cursor?: ListCursor;
}

/** Where the sweep resumes: rows are visited oldest update first, ties broken by id. */
export interface OpenCursor {
  readonly updatedAt: number;
  readonly id: string;
}

/**
 * Every transaction hash a proposal can be found by: the transaction of each sent or executed
 * chunk, and for a classic proposal the hash of each chunk's own transaction (what the network
 * reports whoever sends it).
 */
export function txHashesOf(p: Proposal): string[] {
  const out = new Set<string>();
  for (const c of p.chunks) {
    if (c.txHash) out.add(c.txHash);
    if ("txHash" in c.signable && typeof c.signable.txHash === "string") out.add(c.signable.txHash);
  }
  return [...out];
}

/** Stored as " h1 h2 " so a lookup is a plain substring match on one indexed-free column. */
export const txColumn = (p: Proposal): string => ` ${txHashesOf(p).join(" ")} `;

export interface ListPage {
  readonly items: readonly StoredProposal[];
  readonly next?: ListCursor;
}

/** Another writer changed the proposal first; reload and try again. */
export class StoreConflict extends Error {
  constructor() {
    super("The proposal changed while it was being updated");
    this.name = "StoreConflict";
  }
}

export interface PoolStore {
  /** Short name of the adapter, shown by the health endpoint. */
  readonly kind: string;
  get(id: string): Promise<StoredProposal | undefined>;
  /**
   * Insert when `expectedVersion` is null (a stored id is a conflict), otherwise replace if the
   * stored version equals it. Returns the new version (1 on insert). Compare and swap, so two
   * writers never overwrite each other.
   */
  put(
    entry: {
      readonly proposal: Proposal;
      readonly proof: ProposerProof;
      readonly updatedAt: number;
    },
    expectedVersion: number | null,
  ): Promise<number>;
  /** Newest first, by (createdAt, id). */
  list(query: ListQuery): Promise<ListPage>;
  countOpen(network: NetworkName, treasury: string): Promise<number>;
  /** Open proposals, oldest update first, a page at a time after `after`, for the sweep. */
  listOpen(limit: number, after?: OpenCursor): Promise<readonly StoredProposal[]>;
  /** Proposals with a chunk whose transaction hash is `hash`. */
  findByTx(network: NetworkName, hash: string, limit: number): Promise<readonly StoredProposal[]>;
  stats(): Promise<{ readonly proposals: number; readonly open: number }>;
  /**
   * Delete proposals that ended without ever paying and never received an approval (expired or
   * cancelled), last changed before `time`. Executed proposals and any proposal that ever received
   * an approval are kept. Returns how many were deleted.
   */
  pruneUnapproved(time: number): Promise<number>;
  close(): Promise<void>;
}

export const isOpenStatus = (s: ProposalStatus): boolean => OPEN_STATUSES.includes(s);
