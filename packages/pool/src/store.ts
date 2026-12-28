import type {
  EventType,
  NetworkName,
  PoolEvent,
  Proposal,
  ProposalStatus,
  ProposerProof,
  ReadTokenKind,
  WebhookFormat,
  WebhookStatus,
} from "@motion-carried/core";
import { OPEN_STATUSES } from "@motion-carried/core";
import type { BookRegistration, BookState, BooksStore } from "@motion-carried/indexer";
import type { EventInfo } from "./events.js";
import type { SecretBox } from "./secret-box.js";

/** What both stores are given when they are opened. */
export interface StoreOptions {
  /** Seals webhook URLs and secrets in the database; without it they are stored as given. */
  readonly secretBox?: SecretBox;
  /** The clock for schema steps that stamp a time. Seconds. */
  readonly now?: () => number;
  /** Where one line goes when a schema step runs or webhook rows are sealed. Counts only, never a value. Silent when not given. */
  readonly log?: (line: string) => void;
}

export interface StoredProposal {
  readonly proposal: Proposal;
  readonly proof: ProposerProof;
  /** Rises on every change. */
  readonly version: number;
  /**
   * The pool's own running number for this treasury: 1 for the first proposal it stored, then 2, and so on.
   * A number is never issued twice, even after the proposal that had it is deleted. It is a
   * convenience for people ("#12"), assigned here, never signed, never part of the id, and different
   * in another pool. Nothing is decided by it.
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
  /** When the hook was last registered again, which replaces its secret. */
  readonly rotatedAt?: number;
  readonly lastAt?: number;
  readonly lastOk?: boolean;
  readonly lastResult?: string;
}

export type NewWebhook = Omit<
  WebhookRow,
  | "status"
  | "reason"
  | "failStreak"
  | "createdAt"
  | "rotatedAt"
  | "lastAt"
  | "lastOk"
  | "lastResult"
>;

/** After this many failed attempts in a row a webhook is disabled until a signer registers it again. */
export const WEBHOOK_DISABLE_AFTER = 8;

/** Limits `upsertWebhook` enforces in the same transaction that stores the hook. */
export interface WebhookCaps {
  /** Hooks one treasury may have, active or not. */
  readonly perTreasury: number;
  /** Active hooks one receiver may have across all treasuries (see hostkey.ts). */
  readonly perHost: number;
  /** Active hooks one treasury may point at one receiver: a shared receiver (a chat service's address) cannot be filled by one treasury for everyone. */
  readonly perHostPerTreasury?: number;
}

/** A new webhook would pass a cap. `scope` says which one. */
export class WebhookCapReached extends Error {
  readonly scope: "treasury" | "host" | "host-treasury";
  readonly limit: number;
  constructor(scope: "treasury" | "host" | "host-treasury", limit: number) {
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

/** Limits `registerBook` enforces in the same transaction that stores the book. */
export interface BookCaps {
  /** Books the pool keeps in all. */
  readonly pool: number;
  /** Books one registrant may have in use at once. */
  readonly perRegistrant: number;
  /**
   * Only books used since this time count against the registrant, so a book that is kept because
   * the chain could not rebuild it does not hold its registrant's place for ever.
   */
  readonly activeSince?: number;
  /**
   * Books that may be kept without a verified creation transaction. The rest of the pool is kept for
   * treasuries that proved their creation, which are the ones the product itself creates, so a
   * crowd of bare registrations cannot take every place from them.
   */
  readonly open?: number;
}

/** A new book would pass a cap. `scope` says which one. */
export class BookCapReached extends Error {
  readonly scope: "pool" | "registrant" | "open";
  readonly limit: number;
  constructor(scope: "pool" | "registrant" | "open", limit: number) {
    super(
      scope === "pool"
        ? "The pool keeps as many books as it may"
        : scope === "open"
          ? "The pool keeps as many books without a verified creation as it may"
          : "This registrant has as many books as it may",
    );
    this.name = "BookCapReached";
    this.scope = scope;
    this.limit = limit;
  }
}

/** A read token as stored: its public id and the hash of its secret, never the secret. */
export interface ReadTokenRow {
  readonly id: string;
  readonly network: NetworkName;
  readonly treasury: string;
  readonly kind: ReadTokenKind;
  /** SHA-256 of the secret part, hex. */
  readonly hash: string;
  /** The signer id of whoever issued it; the token works only while that signer stays one. */
  readonly issuer: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly revokedAt?: number;
}

/** Where a pass over the active tokens resumes: rows are visited by network, treasury, then id. */
export interface ReadTokenCursor {
  readonly network: NetworkName;
  readonly treasury: string;
  readonly id: string;
}

/** A treasury or a token would pass a cap. */
export class ReadCapReached extends Error {
  readonly scope: "private" | "tokens";
  readonly limit: number;
  constructor(scope: "private" | "tokens", limit: number) {
    super(
      scope === "private"
        ? "The pool keeps as many private treasuries as it may"
        : "This treasury has as many active read tokens as it may",
    );
    this.name = "ReadCapReached";
    this.scope = scope;
    this.limit = limit;
  }
}

/** How big the data is, for the operator's alerts. */
export interface StoreFootprint {
  /** The size of the database in bytes, when the store can tell. */
  readonly databaseBytes?: number;
  /** The largest stored proposal document, in bytes. */
  readonly largestProposalBytes: number;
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
   * writers never overwrite each other. Every write that can add events first takes the treasury's
   * lock, so a treasury's events commit in the order their `seq` is given.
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
  upsertWebhook(
    w: NewWebhook,
    now: number,
    caps?: WebhookCaps,
    /** The signer who registered it. With it the change is written to the treasury's event log, in the same transaction. */
    by?: string,
  ): Promise<WebhookRow>;
  /**
   * Record that a registration or removal proof was used. True the first time, false when the same
   * proof (`key`) was already used and has not yet expired. Expired records are dropped here.
   */
  useWebhookProof(key: string, now: number, expiresAt: number): Promise<boolean>;
  webhooksOf(network: NetworkName, treasury: string): Promise<readonly WebhookRow[]>;
  getWebhook(id: string): Promise<WebhookRow | undefined>;
  /** Delete the webhook and every delivery waiting for it. With `change` (the signer and the time) the removal is written to the event log. */
  removeWebhook(
    id: string,
    change?: { readonly by: string; readonly at: number },
  ): Promise<boolean>;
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
  /** Whether the treasury turned private reads on. */
  isPrivate(network: NetworkName, treasury: string): Promise<boolean>;
  /**
   * Turn private reads on. False when they already were. The count of private treasuries and the
   * insert are one transaction, so two requests cannot both pass `cap`; a refused one throws
   * ReadCapReached. A change writes an `access.changed` event naming `by`, in the same transaction.
   */
  enablePrivate(
    network: NetworkName,
    treasury: string,
    by: string,
    at: number,
    cap: number,
  ): Promise<boolean>;
  /**
   * Turn private reads off and revoke every token of the treasury, in one transaction, with an
   * `access.changed` event naming `by`. False when they were off (nothing is written then).
   */
  disablePrivate(network: NetworkName, treasury: string, at: number, by: string): Promise<boolean>;
  /**
   * Store a token and write the `access.changed` event naming its issuer. The count of the
   * treasury's active tokens, the insert and the event are one transaction; past `cap` it throws
   * ReadCapReached.
   */
  addReadToken(token: ReadTokenRow, cap: number): Promise<void>;
  getReadToken(id: string): Promise<ReadTokenRow | undefined>;
  /** Every token of a treasury the pool still keeps, oldest first, revoked and expired ones included. */
  readTokensOf(network: NetworkName, treasury: string): Promise<readonly ReadTokenRow[]>;
  /**
   * Revoke a token. False when it was revoked already or does not exist. With `by`, a signer's
   * revocation, it also writes an `access.changed` event; the sweep revokes without one.
   */
  revokeReadToken(id: string, at: number, by?: string): Promise<boolean>;
  /** Tokens that are neither revoked nor expired at `now`, a page at a time after `after`, for the sweep. */
  activeReadTokens(
    now: number,
    limit: number,
    after?: ReadTokenCursor,
  ): Promise<readonly ReadTokenRow[]>;
  /** Delete the tokens that expired before `time`. Returns how many. */
  purgeReadTokens(time: number): Promise<number>;
  /** Newest first, by (createdAt, id). */
  list(query: ListQuery): Promise<ListPage>;
  countOpen(network: NetworkName, treasury: string): Promise<number>;
  /** Open proposals, oldest update first, a page at a time after `after`, for the sweep. */
  listOpen(limit: number, after?: OpenCursor): Promise<readonly StoredProposal[]>;
  /** Proposals with a chunk whose transaction hash is `hash`. */
  findByTx(network: NetworkName, hash: string, limit: number): Promise<readonly StoredProposal[]>;
  /**
   * How many proposals a treasury has stored that have not paid anything, ended ones included.
   * Proposals that paid are kept for the books and do not count, so a busy honest treasury never
   * reaches the cap by paying.
   */
  countStored(network: NetworkName, treasury: string): Promise<number>;
  /** How many proposals a treasury has that paid at least one chunk. */
  countPaid(network: NetworkName, treasury: string): Promise<number>;
  stats(): Promise<{ readonly proposals: number; readonly open: number }>;
  footprint(): Promise<StoreFootprint>;
  /**
   * Delete proposals that ended without paying anything (expired or cancelled, approved or not),
   * last changed before `time`, with their events and queued deliveries. A proposal that paid a chunk,
   * fully or in part, is the books' record and is kept. Returns how many were deleted.
   */
  pruneEnded(time: number): Promise<number>;
  /**
   * Add a treasury, or return the one already registered. With `caps` the counts and the insert are
   * one transaction, so two registrations cannot both pass a cap that only one fits under; a
   * refused one throws BookCapReached.
   */
  registerBook(
    reg: BookRegistration,
    caps?: BookCaps,
  ): Promise<{ readonly state: BookState; readonly created: boolean }>;
  /** Record that a book was read, registered again or given movements, at most once per `gapSeconds`. */
  touchBook(network: NetworkName, treasury: string, now: number, gapSeconds: number): Promise<void>;
  /**
   * Release the books nobody has used since `before` that the chain can give back: every classic
   * book (Horizon keeps its history), and a smart book that holds no movement and no verified
   * creation. Every other smart book is kept, because the RPC keeps only a few days and a released
   * book could not be rebuilt. Returns how many were released.
   */
  releaseIdleBooks(before: number): Promise<number>;
  /**
   * Give back what nobody uses any more, so a slot cannot be held for ever by a treasury that went
   * quiet: a webhook that was switched off (or never delivered) and has not been registered again,
   * tried or answered since `before`, with its queued deliveries; and the private-reads slot of a
   * treasury enabled before `before` that holds nothing else here (no proposal, no book, no
   * webhook, no read token that is still valid at `now`), with its expired or revoked tokens. A
   * treasury that comes back turns private reads on again; nothing it held is exposed meanwhile,
   * because nothing is left.
   */
  releaseIdle(
    before: number,
    now: number,
  ): Promise<{ readonly hooks: number; readonly privateReads: number }>;
  /**
   * Bring every webhook row to the form this pool writes (sealed values, keyed digests, no path in a
   * host key) and say how many were rewritten. The store does it once when it opens; it can be asked
   * again because a build running beside this one during a deploy can still write an older form.
   */
  sealWebhooks(): Promise<number>;
  close(): Promise<void>;
}

export const isOpenStatus = (s: ProposalStatus): boolean => OPEN_STATUSES.includes(s);
