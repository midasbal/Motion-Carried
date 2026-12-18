import type {
  EventType,
  NetworkName,
  PoolEvent,
  Proposal,
  ProposalStatus,
  ProposerProof,
  WebhookFormat,
  WebhookStatus,
} from "@motion-carried/core";
import { OPEN_STATUSES } from "@motion-carried/core";
import type { BooksStore } from "@motion-carried/indexer";
import type { EventInfo } from "./events.js";

export interface StoredProposal {
  readonly proposal: Proposal;
  readonly proof: ProposerProof;
  /** Rises on every change. */
  readonly version: number;
  /**
   * The pool's own running number for this treasury: 1 for the first proposal it stored, then 2, and so on.
   * It is a convenience for people ("#12"), assigned here, never signed, never part of the id, and
   * different in another pool. Nothing is decided by it.
   */
  readonly number: number;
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

/** A registered webhook as stored. `url` and `secret` are bearer secrets and never leave the pool. */
export interface WebhookRow {
  readonly id: string;
  readonly network: NetworkName;
  readonly treasury: string;
  readonly url: string;
  /** Full SHA-256 of the URL, hex: what registration proofs are bound to. */
  readonly digest: string;
  /** Host plus the first characters of the digest, safe to show. */
  readonly fingerprint: string;
  readonly format: WebhookFormat;
  readonly events: readonly EventType[];
  readonly labels: boolean;
  /** HMAC key for the json format; null for the chat formats. */
  readonly secret: string | null;
  readonly status: WebhookStatus;
  readonly reason?: string;
  /** Failed attempts in a row since the last success. */
  readonly failStreak: number;
  readonly createdAt: number;
  readonly lastAt?: number;
  readonly lastOk?: boolean;
  readonly lastResult?: string;
}

export type NewWebhook = Omit<
  WebhookRow,
  "status" | "reason" | "failStreak" | "createdAt" | "lastAt" | "lastOk" | "lastResult"
>;

/** After this many failed attempts in a row a webhook is disabled until a signer registers it again. */
export const WEBHOOK_DISABLE_AFTER = 8;

export interface ClaimedDelivery {
  readonly id: number;
  /** Attempts already made. */
  readonly attempts: number;
  readonly webhook: WebhookRow;
  readonly event: PoolEvent;
}

export type DeliveryOutcome =
  | { readonly kind: "ok"; readonly result: string }
  /** The webhook does not want this event type: finished, not counted as a delivery. */
  | { readonly kind: "skip" }
  | { readonly kind: "retry"; readonly at: number; readonly result: string }
  /** No more attempts for this event. `disable` also turns the webhook off, with that reason. */
  | { readonly kind: "dead"; readonly result: string; readonly disable?: string };

export interface EventQuery {
  readonly network: NetworkName;
  readonly treasury: string;
  readonly limit: number;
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

export interface PoolStore extends BooksStore {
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
    info?: EventInfo,
  ): Promise<number>;
  /** Newest first. */
  listEvents(q: EventQuery): Promise<readonly PoolEvent[]>;
  /** Add a webhook, or replace the one with the same URL (new settings, active again). */
  upsertWebhook(w: NewWebhook, now: number): Promise<WebhookRow>;
  webhooksOf(network: NetworkName, treasury: string): Promise<readonly WebhookRow[]>;
  getWebhook(id: string): Promise<WebhookRow | undefined>;
  /** Delete the webhook and every delivery waiting for it. */
  removeWebhook(id: string): Promise<boolean>;
  /**
   * Take up to `limit` deliveries that are due for active webhooks and hold them for `leaseSeconds`
   * (so another pool process, or a slow attempt, does not send them twice at once).
   */
  claimDeliveries(
    now: number,
    limit: number,
    leaseSeconds: number,
  ): Promise<readonly ClaimedDelivery[]>;
  finishDelivery(id: number, outcome: DeliveryOutcome, now: number): Promise<void>;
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
