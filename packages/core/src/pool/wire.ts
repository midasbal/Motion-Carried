/**
 * THE POOL'S WIRE FORMAT, in one place. JSON over HTTP; every answer is verified by the client
 * (verify.ts) and none is trusted. Errors are `{ error: { code, message, details? } }` with the
 * HTTP status of POOL_ERROR_STATUS.
 *
 *   GET  /v1/health                          PoolHealth
 *   POST /v1/proposals                       CreateRequest        -> PoolProposal (201, or 200 if known)
 *   GET  /v1/proposals?treasury=&status=&limit=&cursor=   -> PoolList      (status: a list of statuses or "open"; public by treasury address, without labels)
 *   GET  /v1/proposals/{id}                  -> PoolProposal      (ETag; If-None-Match gives 304)
 *   POST /v1/proposals/{id}/approvals        ApprovalsRequest     -> PoolProposal
 *   POST /v1/proposals/{id}/executions       ExecutionRequest     -> ExecutionResult   (a hint, see below)
 *   POST /v1/proposals/{id}/cancel           CancelRequest        -> PoolProposal
 *   POST /v1/proposals/{id}/withdraw         WithdrawRequest      -> PoolProposal
 *   GET  /v1/transactions/{hash}             -> PoolList          (proposals with a chunk behind this transaction)
 *   GET  /v1/treasuries/{address}/feed.atom  Atom 1.0 feed of the treasury's recent events (ETag), numbers only
 *   GET  /v1/treasuries/{address}/events?after=&limit=   -> PoolEvents  (numbers only; `after` is a seq)
 *   GET  /v1/treasuries/{address}/webhooks   -> WebhookList       (never a URL or a secret)
 *   POST /v1/treasuries/{address}/webhooks   WebhookRegisterRequest -> WebhookRegistered (201; the secret once)
 *   DELETE /v1/treasuries/{address}/webhooks/{id}   WebhookRemoveRequest -> {removed}
 *   POST /v1/treasuries                      BookRegisterRequest -> BookKept (200, whether the book is new or already kept; the status is read from the books route)
 *   GET  /v1/treasuries/{address}/books      -> BookStatus        (ETag; where the pool's books of the treasury stand)
 *   GET  /v1/treasuries/{address}/movements?asset=&after=&limit=  -> MovementPage  (ETag)
 *   GET  /v1/treasuries/{address}/statement  -> Statement         (proved against the chain at the moment of the request)
 *   POST   /v1/treasuries/{address}/private             ReadAccessChange -> {private: true}   (a current signer turns private reads on)
 *   DELETE /v1/treasuries/{address}/private             ReadAccessChange -> {private: false}  (and revokes every read token of the treasury)
 *   POST   /v1/treasuries/{address}/read-tokens         ReadTokenIssueRequest -> ReadTokenIssued (201; the token once)
 *   GET    /v1/treasuries/{address}/read-tokens         -> ReadTokenList      (needs a read token itself)
 *   DELETE /v1/treasuries/{address}/read-tokens/{id}    ReadAccessChange -> {revoked}
 *
 * Private reads: a treasury whose signers turned them on is read only with a read token, sent as
 * `Authorization: Bearer TOKEN` (several tokens of the pool may be sent, separated by commas, when
 * the treasury is not known before the read), or for its Atom feed as `?token=` in the URL (a feed
 * token, valid for that feed only). A read without a valid token of a private treasury is answered
 * exactly as a treasury the pool knows nothing about: an empty list, empty events, an empty feed,
 * `not_found` for a proposal or for books. A token the pool does not accept is treated as no token.
 *
 * Privacy: a pool hides nothing by itself. Listing a treasury's proposals needs only the treasury's
 * address, and one proposal needs its id, which is a hash of its content and not a secret. A list
 * leaves out each proposal's label; everything else (payees, amounts, creator) is in the proposal
 * itself. Whoever must keep a payment plan private runs their own pool.
 *
 * Events (PoolEvent) are written by the pool whenever a stored proposal changes, one log per treasury,
 * and drive both the feed and the webhooks. Registering or removing a webhook takes a proof from a
 * current signer of the treasury (a G key or a passkey) over `webhookMessage`, which names the
 * action, treasury, the digest of the URL and the time. A json delivery carries `x-mc-event-id`
 * (stable per event, for deduplication), `x-mc-timestamp` and `x-mc-signature: v1=` followed by the
 * hex HMAC-SHA256, with the registration secret, of `<timestamp>.<body>`.
 *
 * An execution is never taken on a caller's word. POST .../executions is a hint: the pool reads
 * the transaction from the chain itself and records the chunk as executed only when the chain
 * shows a successful transaction that carries this chunk's authorization (smart) or is this
 * chunk's transaction (classic). Anything else changes nothing.
 *
 * A signature on cancel or withdraw proves control of a G key and nothing more. It covers the time it
 * was made (`at`): the pool refuses one far from its clock and accepts each proof once. An approval that
 * was shared is a bearer authorization until its expiry: cancelling or withdrawing removes it from
 * this pool, it does not unsign it.
 */
import type { NetworkName } from "../network.js";
import type {
  ApprovalSession,
  Expiry,
  HeadroomRecord,
  Proposal,
  ProposalKind,
  ProposalStatus,
  Signable,
} from "../proposals/model.js";
import type { ProposalPurpose } from "../proposals/purpose.js";
import type { ReadAccessAction } from "./proof.js";

/** Limits both sides know, so a client can refuse before sending what the pool would refuse. */
export const POOL_LIMITS = {
  bodyBytes: 256 * 1024,
  chunks: 50,
  label: 200,
  openPerTreasury: 25,
  sessions: 32,
  listDefault: 25,
  listMax: 100,
} as const;

/** What a creator sends: the fixed part of a proposal. Status, history and approvals are the pool's. */
export interface ProposalDraft {
  readonly version: 1;
  readonly id: string;
  readonly kind: ProposalKind;
  readonly network: NetworkName;
  readonly treasury: string;
  readonly creator: string;
  readonly createdAt: number;
  readonly expiry: Expiry;
  readonly label?: string;
  readonly chunks: readonly Signable[];
  readonly headroom?: readonly HeadroomRecord[];
}

/** The fixed part of a proposal, ready to send. */
export function draftOf(p: Proposal): ProposalDraft {
  return {
    version: 1,
    id: p.id,
    kind: p.kind,
    network: p.network,
    treasury: p.treasury,
    creator: p.creator,
    createdAt: p.createdAt,
    expiry: p.expiry,
    ...(p.label === undefined ? {} : { label: p.label }),
    chunks: p.chunks.map((c) => c.signable),
    ...(p.headroom === undefined ? {} : { headroom: p.headroom }),
  };
}

/**
 * How the creator shows control of a current signer key.
 * - ed25519: a SEP-53 style message signature by a G key (classic signers, Delegated G signers,
 *   External Ed25519 signers). A wallet's signMessage produces one.
 * - approval: the creator's own complete approval session, sent with the request. Works for every
 *   signer kind, including passkeys, wallets without message signing and contract signers.
 */
export type ProposerProof =
  | { readonly kind: "ed25519"; readonly publicKey: string; readonly signature: string }
  | { readonly kind: "approval"; readonly signer: string }
  | PasskeyActionProof;

export interface CreateRequest {
  readonly draft: ProposalDraft;
  readonly proof: ProposerProof;
  /** Required with an approval proof; the session that is the proof. */
  readonly session?: ApprovalSession;
}

export interface ApprovalsRequest {
  readonly session: ApprovalSession;
}

export interface ExecutionRequest {
  readonly chunk: number;
  readonly txHash: string;
}

/**
 * Proof that a signer asks for a cancel or a withdraw, over the message of proof.ts:
 * - a G key's SEP-53 signature (classic signers, Delegated G signers, External Ed25519 signers), or
 * - a passkey assertion whose challenge is the hash of that message (a passkey signer).
 */
export type ActionProof = GKeyActionProof | PasskeyActionProof;

export interface GKeyActionProof {
  readonly publicKey: string;
  readonly signature: string;
}

export interface PasskeyActionProof {
  readonly kind: "webauthn";
  /** The WebAuthn verifier contract of the signer. */
  readonly verifier: string;
  /** Hex of the signer's key data: the 65 byte P-256 key then the credential id. */
  readonly keyData: string;
  /** Hex of the encoded assertion (the same encoding an approval uses). */
  readonly signature: string;
}

export const isPasskeyProof = (p: ActionProof): p is PasskeyActionProof =>
  (p as PasskeyActionProof).kind === "webauthn";

/** Cancel: the creator or any current signer, by message signature with a G key or a passkey. */
export interface CancelRequest {
  /** Unix seconds when the proof was made; it is part of what is signed. The pool refuses a proof far from its clock, and one it has seen. */
  readonly at: number;
  readonly proof: ActionProof;
  readonly reason?: string;
}

/** Withdraw: the approver, by message signature with the key behind their approval. */
export interface WithdrawRequest {
  /** The signer id of the approval to remove. */
  readonly signer: string;
  /** Unix seconds when the proof was made; see CancelRequest. */
  readonly at: number;
  readonly proof: ActionProof;
}

/** A proposal with the server's view of it. Clients verify all of it and trust none of it. */
export interface PoolProposal {
  readonly proposal: Proposal;
  readonly proof: ProposerProof;
  /** Rises on every change; it is the ETag. */
  readonly version: number;
  /**
   * The pool's own running number for this treasury ("#12"). Assigned by the pool, not signed, not
   * part of the id, and different in another pool: show it next to the short id, never instead of it.
   * Absent from older pools.
   */
  readonly number?: number;
  readonly serverTime: number;
  readonly ledger?: number;
  /**
   * Set by the client, never by the pool: executed chunks that could not be checked against the
   * chain (older than the RPC keeps, or the network could not be read). They are not confirmed.
   */
  readonly unverified?: readonly UnverifiedChunk[];
}

export interface UnverifiedChunk {
  readonly chunk: number;
  readonly reason: string;
}

export interface PoolListItem {
  readonly id: string;
  readonly kind: ProposalKind;
  readonly status: ProposalStatus;
  readonly treasury: string;
  readonly network: NetworkName;
  readonly creator: string;
  readonly createdAt: number;
  readonly expiry: Expiry;
  /** What the proposal is for. Never the label: a list is public by treasury address. */
  readonly purpose: ProposalPurpose;
  readonly chunks: number;
  readonly executed: number;
  readonly approvers: number;
  readonly version: number;
  /** The pool's running number for this treasury; see PoolProposal. */
  readonly number?: number;
}

export interface PoolList {
  readonly items: readonly PoolListItem[];
  readonly next?: string;
}

export interface PoolHealth {
  readonly ok: boolean;
  readonly network: NetworkName;
  readonly store: string;
  /** The commit the pool was built from, when the host says (Railway does). Absent otherwise. */
  readonly build?: string;
  readonly ledger?: number;
  /** Proposals stored, and how many of them are open. */
  readonly proposals: number;
  readonly open: number;
  /** Most proposals the pool keeps before it refuses new ones. */
  readonly proposalCeiling: number;
  /** Books kept now and the most the pool keeps; absent on a pool that keeps no books. */
  readonly books?: { readonly live: number; readonly ceiling: number };
  /** Seconds: how long ended proposals that never paid are kept, and how long until a book is idle. */
  readonly retention: { readonly proposalSeconds: number; readonly idleBookSeconds: number };
  /** The size of the database in bytes, when the store can tell. */
  readonly databaseBytes?: number;
  /** Plain sentences for an operator, empty when the pool is well inside its limits. */
  readonly alerts: readonly string[];
  readonly serverTime: number;
  /** The address the pool counts this caller as for its limits (what its proxy setup resolves to). */
  readonly client?: string;
  /** Only when the pool runs with POOL_DEBUG_HEADERS=1: the forwarding headers it received. */
  readonly forwarded?: Readonly<Record<string, string>>;
}

export interface ExecutionResult {
  /** True when this answer recorded the chunk as executed (or it already was, by this transaction). */
  readonly settled: boolean;
  /**
   * What the chain shows about the transaction: executed, failed (the transaction ran and failed;
   * nothing is recorded), or pending (not seen yet; ask again later).
   */
  readonly state: "executed" | "failed" | "pending";
  /** Why, in a sentence, when the state is failed or pending. Never stored. */
  readonly reason?: string;
  readonly view: PoolProposal;
}

export type PoolErrorCode =
  | "bad_request"
  | "proof_required"
  | "proof_invalid"
  | "not_a_signer"
  | "not_found"
  | "wrong_state"
  | "too_large"
  | "invalid_proposal"
  | "invalid_approval"
  | "invalid_execution"
  | "invalid_webhook"
  | "rate_limited"
  | "chain_unavailable"
  | "internal";

export const POOL_ERROR_STATUS: Readonly<Record<PoolErrorCode, number>> = {
  bad_request: 400,
  proof_required: 401,
  proof_invalid: 401,
  not_a_signer: 403,
  not_found: 404,
  wrong_state: 409,
  too_large: 413,
  invalid_proposal: 422,
  invalid_approval: 422,
  invalid_execution: 422,
  invalid_webhook: 422,
  rate_limited: 429,
  chain_unavailable: 503,
  internal: 500,
};

/** A refusal from the pool, in the one error format of the API. */
export class PoolError extends Error {
  readonly code: PoolErrorCode;
  readonly details: Readonly<Record<string, unknown>> | undefined;
  constructor(code: PoolErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "PoolError";
    this.code = code;
    this.details = details;
  }
  get status(): number {
    return POOL_ERROR_STATUS[this.code];
  }
}

/** The pool sent data that fails verification. Never act on it. */
export class PoolTampered extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PoolTampered";
  }
}

export const PROPOSAL_ID_PATTERN = /^[0-9a-f]{64}$/;
export const TX_HASH_PATTERN = /^[0-9a-f]{64}$/;

/** Statuses that still have work to do: a proposal in one of them is watched against the chain. */
export const OPEN_STATUSES: readonly ProposalStatus[] = [
  "collecting",
  "ready",
  "executing",
  "partially-executed",
];

// ---------------------------------------------------------------- events and webhooks

/**
 * What the pool writes to a treasury's event log whenever a stored proposal changes. Numbers only:
 * no payee, amount or label is ever part of an event.
 * - proposal.created: a new proposal was stored.
 * - approval.added: another signer approved (`approvals` says how many of how many).
 * - approval.withdrawn: a signer took their approvals out of this pool's record (a copy already
 *   shared still works until the proposal expires; this is not a revocation).
 * - proposal.ready: every chunk has the approvals it needs.
 * - chunk.executed: one chunk of several was paid (the last chunk is `proposal.executed`).
 * - proposal.executed: everything was paid.
 * - chunk.consumed: a chunk's authorization was used on chain but no verified transaction is known.
 * - proposal.stopped: some chunks were paid and the rest can no longer run as approved.
 * - proposal.expired: the proposal ran out of time.
 * - proposal.invalidated: a chunk can no longer run as approved (`reason` is a short code).
 * - proposal.cancelled: a signer or the creator cancelled it.
 * - webhook.changed: a signer registered, changed or removed a webhook of the treasury. It says
 *   how many hooks are active and who did it, never the URL.
 * - access.changed: a signer turned private reads on or off, issued a read token or revoked one. It
 *   says who did it and how many tokens are active, and names a token by its id and kind, never by
 *   its value.
 */
export const EVENT_TYPES = [
  "proposal.created",
  "approval.added",
  "approval.withdrawn",
  "proposal.ready",
  "chunk.executed",
  "proposal.executed",
  "chunk.consumed",
  "proposal.stopped",
  "proposal.expired",
  "proposal.invalidated",
  "proposal.cancelled",
  "webhook.changed",
  "access.changed",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export interface PoolEvent {
  /** Rises with every event the pool writes; use it as a cursor. */
  readonly seq: number;
  /** Stable, 32 hex characters: the same transition always has the same id. */
  readonly id: string;
  readonly type: EventType;
  readonly network: NetworkName;
  readonly treasury: string;
  /** The full proposal id; empty for an event about the treasury itself (`webhook.changed`, `access.changed`). */
  readonly proposal: string;
  /** The first 8 characters of the proposal id, how people refer to it; empty with an empty proposal. */
  readonly short: string;
  /** What the proposal is for; absent from events written before it was recorded and from treasury events. */
  readonly purpose?: ProposalPurpose;
  /** Unix seconds the pool wrote the event. */
  readonly at: number;
  readonly ledger?: number;
  /** The transaction, for events that are about one. */
  readonly tx?: string;
  /** Approvers recorded, and how many the most demanding rule needs (null when unknown). */
  readonly approvals?: { readonly have: number; readonly need: number | null };
  readonly chunks?: { readonly done: number; readonly total: number };
  /** Short code for why a proposal was invalidated or stopped. */
  readonly reason?: string;
  /** Only on `webhook.changed`: what was done, by whom (a short signer id) and how many hooks are active now. */
  readonly webhook?: {
    readonly action: "registered" | "removed";
    readonly by: string;
    readonly active: number;
    readonly total: number;
  };
  /**
   * Only on `access.changed`: what was done, by whom (a short signer id), how many read tokens are
   * active after it, and for `issue` and `revoke` the token's public id and kind.
   */
  readonly access?: {
    readonly action: ReadAccessAction;
    readonly by: string;
    readonly active: number;
    readonly token?: { readonly id: string; readonly kind: ReadTokenKind };
  };
}

/**
 * GET /v1/treasuries/{address}/events?after=&limit=. Without `after`, the newest `limit` events,
 * newest first. With `after` (a `seq`), the events after it, oldest first, so a reader that keeps
 * the last `seq` it saw never misses one however many arrived in between.
 */
export interface PoolEvents {
  readonly items: readonly PoolEvent[];
}

/** Most events one events request returns. */
export const EVENTS_PAGE_MAX = 100;

/** A bearer token reads everything of one treasury; a feed token reads its Atom feed and nothing else. */
export type ReadTokenKind = "bearer" | "feed";
export const READ_TOKEN_KINDS: readonly ReadTokenKind[] = ["bearer", "feed"];
/** How long a read token lives when none is asked for, and the longest it may live. */
export const READ_TOKEN_DEFAULT_SECONDS = 30 * 86400;
export const READ_TOKEN_MAX_SECONDS = 90 * 86400;
/** The most tokens one request may carry in its Authorization value. */
export const READ_TOKENS_PER_REQUEST = 8;
/** `mcr_` (bearer) or `mcf_` (feed), the token's public id (16 hex), then its secret (64 hex). */
export const READ_TOKEN_PATTERN = /^mc[rf]_[0-9a-f]{16}_[0-9a-f]{64}$/;

/** Turn private reads on or off, or revoke one token: a current signer's proof over `readAccessMessage`, made at `at`. */
export interface ReadAccessChange {
  readonly at: number;
  readonly proof: ActionProof;
}

/** Issue a read token: the kind and the life asked for are part of the signed message. */
export interface ReadTokenIssueRequest extends ReadAccessChange {
  readonly kind: ReadTokenKind;
  readonly lifetimeSeconds: number;
}

/** What the pool knows of a token. The secret is never part of it. */
export interface ReadTokenInfo {
  readonly id: string;
  readonly kind: ReadTokenKind;
  /** The signer who issued it. */
  readonly issuer: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly revokedAt?: number;
}

/** The token appears here, once, and nowhere else. */
export interface ReadTokenIssued {
  readonly token: string;
  readonly info: ReadTokenInfo;
}

export interface ReadTokenList {
  readonly items: readonly ReadTokenInfo[];
}

export type WebhookFormat = "discord" | "slack" | "json";
export const WEBHOOK_FORMATS: readonly WebhookFormat[] = ["discord", "slack", "json"];

/** Register: a current signer's proof over `webhookMessage("register", ...)`, made at `at`. */
export interface WebhookRegisterRequest {
  readonly url: string;
  readonly format: WebhookFormat;
  /** Event types to send; omitted or empty means all. */
  readonly events?: readonly EventType[];
  /** Put the proposal label in messages. Off unless asked. */
  readonly includeLabels?: boolean;
  /** Unix seconds when the proof was made; the pool refuses one that is far from its own clock. */
  readonly at: number;
  readonly proof: ActionProof;
}

/** Remove: a current signer's proof over `webhookMessage("remove", ...)` naming the hook's id; the URL is not needed. */
export interface WebhookRemoveRequest {
  readonly at: number;
  readonly proof: ActionProof;
}

export type WebhookStatus = "active" | "disabled";

/** What a webhook looks like on the wire. The URL is never part of it. */
export interface WebhookInfo {
  readonly id: string;
  /** The host and a random tag chosen when the hook was stored: enough to tell hooks apart, never the URL. */
  readonly fingerprint: string;
  readonly format: WebhookFormat;
  readonly events: readonly EventType[];
  readonly includeLabels: boolean;
  readonly status: WebhookStatus;
  /** Why it is disabled, when it is. */
  readonly reason?: string;
  readonly createdAt: number;
  /** When the hook was last registered again, which replaces its secret; absent if it never was. */
  readonly rotatedAt?: number;
  readonly last?: { readonly at: number; readonly ok: boolean; readonly result: string };
}

/** The answer to registering: the signing secret appears here once and nowhere else (json format only). */
export interface WebhookRegistered {
  readonly webhook: WebhookInfo;
  readonly secret?: string;
}

export interface WebhookList {
  readonly items: readonly WebhookInfo[];
}

/**
 * Keep the books of a treasury. Open to anyone for a treasury the pool does not keep yet, because it
 * only asks the pool to read public data. What the books open at is never taken on anyone's word:
 * `creationTx` is the transaction that created the treasury, which the pool reads and checks, and
 * its ledger becomes the opening (zero, at creation). Without it the books have no verified
 * opening and a statement asks for a stated checkpoint.
 */
export interface BookRegisterRequest {
  readonly treasury: string;
  /**
   * The ledger the books begin at, for a smart treasury; never earlier than the RPC keeps (the
   * pool moves an earlier start up to it). Ignored when `creationTx` is given: the creation ledger
   * is used.
   */
  readonly fromLedger?: number;
  /** The hash of the transaction that created the treasury. */
  readonly creationTx?: string;
  /**
   * Changing a registration that exists (an earlier start, or a verified creation) takes either a
   * `creationTx` the pool can verify, or a proof by a current signer of the treasury over
   * `bookMessage`, with the time it was made in `at`.
   */
  readonly proof?: ActionProof;
  readonly at?: number;
}

/**
 * The answer to every accepted registration, a first one and one for a book the pool already keeps.
 * It carries no status, so a stranger learns neither that the book was new nor whether the
 * treasury's reads are private; the status is read from the books route, which asks for a read
 * token when there is one.
 */
export interface BookKept {
  readonly treasury: string;
  readonly kept: true;
}

export interface BookCrossCheck {
  readonly id: "second-rpc" | "effects-vs-events";
  readonly ok: boolean;
  readonly text: string;
  readonly checkedAt: number;
  readonly fromLedger: number;
  readonly toLedger: number;
}

export interface BookStatus {
  readonly network: NetworkName;
  readonly treasury: string;
  readonly kind: "smart" | "classic";
  readonly fromLedger: number;
  /** True only when the pool read the creation transaction and it checked out (see `creationTx`). */
  readonly atCreation: boolean;
  /** The creation transaction the opening rests on, when one was verified. */
  readonly creationTx?: string;
  readonly registeredAt: number;
  /** The last ledger the pool has read completely; 0 before the first read. */
  readonly throughLedger: number;
  readonly movements: number;
  readonly gaps: readonly { readonly from: number; readonly to: number; readonly reason: string }[];
  readonly unknownEffects: readonly string[];
  readonly startsAtCreation?: boolean;
  readonly lastSyncAt: number;
  readonly lastError?: string;
  readonly crossChecks: readonly BookCrossCheck[];
  /** Signer and threshold changes of a classic account, from its effects (empty for a smart treasury). */
  readonly authority: readonly unknown[];
  readonly version: number;
  readonly serverTime: number;
}

export interface MovementPage {
  readonly items: readonly unknown[];
  /** Give this as `after` to read the next page; absent on the last one. */
  readonly next?: string;
}

export const BOOKS_LIMITS = { movementsPerPage: 1000, movementsPerBook: 100_000 } as const;
