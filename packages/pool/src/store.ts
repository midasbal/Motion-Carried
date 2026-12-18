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

/** Limits `upsertWebhook` enforces in the same transaction that stores the hook. */
export interface WebhookCaps {
  /** Hooks one treasury may have, active or not. */
  readonly perTreasury: number;
  /** Active hooks one receiver may have across all treasuries (see hostkey.ts). */
  readonly perHost: number;
}

/** A new webhook would pass a cap. `scope` says which one. */
export class WebhookCapReached extends Error {
  readonly scope: "treasury" | "host";
  readonly limit: number;
  constructor(scope: "treasury" | "host", limit: number) {
    super(
      scope === "treasury"
        ? "This treasury has too many webhooks"
        : "This host has too many webhooks",
    );
    this.name = "WebhookCapReached";
    this.scope = scope;
    this.limit = limit;
  }
}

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
  /** Not sent this time and not counted against the hook (a send limit held it back): try again at `at`. */
  | { readonly kind: "defer"; readonly at: number; readonly result: string }
  /** No more attempts for this event. `disable` also turns the webhook off, with that reason. */
  | { readonly kind: "dead"; readonly result: string; readonly disable?: string };

export interface EventQuery {
  readonly network: NetworkName;
  readonly treasury: string;
  readonly limit: number;
  /**
   * A `seq` cursor. Without it, the newest `limit` events, newest first. With it, the events after
   * that seq, oldest first, so a reader that keeps the last seq it saw misses none.
   */
  readonly after?: number;
}

/** What identifies the state of a treasury's event log: how many events, and the highest seq. */
export interface EventMark {
  readonly count: number;
  readonly maxSeq: number;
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
  /** Newest first, or oldest first after a cursor (see EventQuery). */
  listEvents(q: EventQuery): Promise<readonly PoolEvent[]>;
  /**
   * The count and highest seq of a treasury's events. Both go into a feed's ETag: two commits that
   * land out of order change the count even when the highest seq stays the same.
   */
  eventMark(network: NetworkName, treasury: string): Promise<EventMark>;
  /**
   * Add a webhook, or update the one with the same URL (new settings, active again). With `caps`
   * the counts and the insert happen in one transaction, so two registrations cannot both pass a
   * cap that only one fits under; a refused one throws WebhookCapReached. Updating a hook never
   * resets its failure count; a disabled hook that is switched back on has one failure left.
   */
  upsertWebhook(w: NewWebhook, now: number, caps?: WebhookCaps): Promise<WebhookRow>;
  /**
   * Record that a registration or removal proof was used. True the first time, false when the same
   * proof (`key`) was already used and has not yet expired. Expired records are dropped here.
   */
  useWebhookProof(key: string, now: number, expiresAt: number): Promise<boolean>;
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
