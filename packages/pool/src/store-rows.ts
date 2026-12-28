import {
  canonicalJson,
  type EventType,
  type MovementJson,
  type NetworkName,
  type PoolEvent,
  type Proposal,
  type ProposerProof,
  type ReadTokenKind,
} from "@motion-carried/core";
import type { NewEvent } from "./events.js";
import { openStored, type SecretBox } from "./secret-box.js";
import type { ReadTokenRow, StoredProposal, WebhookRow } from "./store.js";

/**
 * Row shapes and the functions that turn them into the pool's own types, once for both stores.
 * SQLite returns numbers where Postgres returns text for 64 bit columns, so every number is read
 * through `Number`.
 */

type Num = number | string;

export interface ProposalDbRow {
  proposal: string;
  proof: string;
  version: Num;
  number: Num | null;
  updated_at: Num;
}

/** The columns of a proposal row that `toStored` reads, with an optional table prefix such as `p.`. */
export const proposalColumnList = (prefix = ""): string[] =>
  ["proposal", "proof", "version", "updated_at", "number"].map((c) => `${prefix}${c}`);

export const PROPOSAL_COLUMNS = proposalColumnList().join(", ");

export const toStored = (r: ProposalDbRow): StoredProposal => ({
  proposal: JSON.parse(r.proposal) as Proposal,
  proof: JSON.parse(r.proof) as ProposerProof,
  version: Number(r.version),
  updatedAt: Number(r.updated_at),
  number: Number(r.number ?? 0),
});

export interface EventDbRow {
  seq: Num;
  id: string;
  network: string;
  treasury: string;
  proposal: string;
  type: string;
  at: Num;
  data: string;
}

export const EVENT_COLUMN_LIST = [
  "seq",
  "id",
  "network",
  "treasury",
  "proposal",
  "type",
  "at",
  "data",
];
export const EVENT_COLUMNS = EVENT_COLUMN_LIST.join(", ");

export const eventOf = (r: EventDbRow): PoolEvent =>
  ({
    ...(JSON.parse(r.data) as Record<string, unknown>),
    seq: Number(r.seq),
    id: r.id,
    type: r.type as EventType,
    network: r.network as NetworkName,
    treasury: r.treasury,
    proposal: r.proposal,
    at: Number(r.at),
  }) as PoolEvent;

/** The parts of an event kept in its JSON column. */
export const eventData = (e: NewEvent): string =>
  canonicalJson({
    short: e.short,
    ...(e.purpose === undefined ? {} : { purpose: e.purpose }),
    ...(e.ledger === undefined ? {} : { ledger: e.ledger }),
    ...(e.tx === undefined ? {} : { tx: e.tx }),
    ...(e.approvals === undefined ? {} : { approvals: e.approvals }),
    ...(e.chunks === undefined ? {} : { chunks: e.chunks }),
    ...(e.reason === undefined ? {} : { reason: e.reason }),
    ...(e.webhook === undefined ? {} : { webhook: e.webhook }),
    ...(e.access === undefined ? {} : { access: e.access }),
  });

export interface WebhookDbRow {
  id: string;
  network: string;
  treasury: string;
  url: string;
  digest: string;
  fingerprint: string;
  format: string;
  events: string;
  labels: Num;
  secret: string | null;
  status: string;
  reason: string | null;
  fail_streak: Num;
  created_at: Num;
  rotated_at: Num | null;
  last_at: Num | null;
  last_ok: Num | null;
  last_result: string | null;
}

export const webhookOf = (r: WebhookDbRow, box: SecretBox | undefined): WebhookRow => ({
  id: r.id,
  network: r.network as NetworkName,
  treasury: r.treasury,
  url: openStored(box, r.url),
  digest: r.digest,
  fingerprint: r.fingerprint,
  format: r.format as WebhookRow["format"],
  events: JSON.parse(r.events) as EventType[],
  labels: Number(r.labels) === 1,
  secret: r.secret === null ? null : openStored(box, r.secret),
  status: r.status as WebhookRow["status"],
  ...(r.reason === null ? {} : { reason: r.reason }),
  failStreak: Number(r.fail_streak),
  createdAt: Number(r.created_at),
  ...(r.rotated_at === null ? {} : { rotatedAt: Number(r.rotated_at) }),
  ...(r.last_at === null ? {} : { lastAt: Number(r.last_at) }),
  ...(r.last_ok === null ? {} : { lastOk: Number(r.last_ok) === 1 }),
  ...(r.last_result === null ? {} : { lastResult: r.last_result }),
});

/** The notices (events that belong to no proposal) a treasury keeps, newest first, whatever its flags. */
export const NOTICES_KEPT = 200;

/** Why a webhook whose sealed parts cannot be opened is switched off. */
export const UNSEALABLE =
  "The pool cannot open this webhook's stored address or secret: POOL_SECRET_KEY is not the key it was sealed with. Set the original POOL_SECRET_KEY, or register the webhook again.";

/** The webhook, or undefined when its sealed address or secret cannot be opened with this key. */
export function openWebhook(r: WebhookDbRow, box: SecretBox | undefined): WebhookRow | undefined {
  try {
    return webhookOf(r, box);
  } catch {
    return undefined;
  }
}

/**
 * What a listing shows for a webhook that cannot be opened: nothing sealed, switched off, with the
 * reason, so one such row neither hides the others nor fails the listing.
 */
export const unopenedWebhook = (r: WebhookDbRow): WebhookRow => ({
  id: r.id,
  network: r.network as NetworkName,
  treasury: r.treasury,
  url: "",
  digest: r.digest,
  fingerprint: r.fingerprint,
  format: r.format as WebhookRow["format"],
  events: [],
  labels: false,
  secret: null,
  status: "disabled",
  reason: UNSEALABLE,
  failStreak: Number(r.fail_streak),
  createdAt: Number(r.created_at),
});

export interface MovementDbRow {
  id: string;
  source: string;
  ledger: Num;
  closed_at: Num;
  tx_hash: string;
  asset: string;
  delta: string;
  kind: string;
  counterparty: string | null;
  muxed_id: string | null;
  token: string | null;
  folded: Num | null;
  bulk: Num | null;
}

export const movementOf = (r: MovementDbRow): MovementJson => ({
  id: r.id,
  source: r.source as MovementJson["source"],
  ledger: Number(r.ledger),
  closedAt: Number(r.closed_at),
  txHash: r.tx_hash,
  asset: r.asset,
  delta: r.delta,
  kind: r.kind as MovementJson["kind"],
  ...(r.counterparty === null ? {} : { counterparty: r.counterparty }),
  ...(r.muxed_id === null ? {} : { muxedId: r.muxed_id }),
  ...(r.token === null ? {} : { token: r.token }),
  ...(r.folded === null || r.folded === undefined ? {} : { folded: Number(r.folded) }),
  ...(r.bulk === null || r.bulk === undefined || Number(r.bulk) !== 1
    ? {}
    : { bulk: true as const }),
});

export interface ReadTokenDbRow {
  id: string;
  network: string;
  treasury: string;
  kind: string;
  hash: string;
  issuer: string;
  issued_at: Num;
  expires_at: Num;
  revoked_at: Num | null;
}

export const readTokenOf = (r: ReadTokenDbRow): ReadTokenRow => ({
  id: r.id,
  network: r.network as NetworkName,
  treasury: r.treasury,
  kind: r.kind as ReadTokenKind,
  hash: r.hash,
  issuer: r.issuer,
  issuedAt: Number(r.issued_at),
  expiresAt: Number(r.expires_at),
  ...(r.revoked_at === null ? {} : { revokedAt: Number(r.revoked_at) }),
});

/**
 * The size of the largest stored proposal, without reading every proposal each time it is asked
 * for. Each write raises it at once; a full read of the table (the only way to learn a smaller
 * answer after deletions) is made at most once an hour.
 */
export class LargestProposal {
  private bytes = 0;
  private scannedAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly everyMs = 3_600_000,
    private readonly clock: () => number = Date.now,
  ) {}

  /** A proposal of this many bytes was just written. */
  saw(n: number): void {
    if (n > this.bytes) this.bytes = n;
  }

  /** The largest size, reading the table with `scan` only when the last full read is old. */
  async read(scan: () => Promise<number> | number): Promise<number> {
    if (this.clock() - this.scannedAt >= this.everyMs) {
      const found = await scan();
      this.scannedAt = this.clock();
      this.bytes = Math.max(found, 0);
    }
    return this.bytes;
  }
}
