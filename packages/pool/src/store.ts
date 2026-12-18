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
  /** Open proposals, oldest update first, for the sweep. */
  listOpen(limit: number): Promise<readonly StoredProposal[]>;
  stats(): Promise<{ readonly proposals: number; readonly open: number }>;
  /** Delete finished proposals last changed before `time`. Returns how many. */
  deleteFinishedBefore(time: number): Promise<number>;
  close(): Promise<void>;
}

export const isOpenStatus = (s: ProposalStatus): boolean => OPEN_STATUSES.includes(s);
