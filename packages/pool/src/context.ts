import { randomBytes } from "node:crypto";
import {
  canonicalJson,
  DEFAULT_ALLOWED_ORIGINS,
  POOL_LIMITS,
  PoolError,
  type PoolProposal,
  type Proposal,
} from "@motion-carried/core";
import type { PoolBooks } from "./books.js";
import type { PoolChain } from "./chain.js";
import type { EventInfo } from "./events.js";
import { RateLimiter } from "./limits.js";
import { fail } from "./respond.js";
import type { WebhookIo } from "./ssrf.js";
import { type PoolStore, StoreConflict, type StoredProposal } from "./store.js";

export interface RuntimeLimits {
  readonly writesPerIpPerMinute: number;
  readonly readsPerIpPerMinute: number;
  readonly createsPerTreasuryPerHour: number;
  /** New proposals one creator may add per hour, across treasuries. */
  readonly createsPerCreatorPerHour: number;
  readonly openPerTreasury: number;
  /** New proposals one address may add per hour, across treasuries and signers. */
  readonly createsPerIpPerHour: number;
  /** New proposals the whole pool accepts per hour. */
  readonly createsGlobalPerHour: number;
  /** Proposals the pool keeps in total; past it creation is refused until the sweep clears old ones. */
  readonly maxProposals: number;
  /** Execution hints one address may send per minute. */
  readonly hintsPerIpPerMinute: number;
  /** New execution hints one address may send for one proposal per hour. */
  readonly hintsPerProposalPerHour: number;
  /** How far a draft's createdAt may differ from the pool's clock, in seconds. */
  readonly clockSkewSeconds: number;
  /** How often one proposal is checked against the chain on reads, in seconds. */
  readonly refreshSeconds: number;
  /** Webhooks one treasury may have, active or not. */
  readonly webhooksPerTreasury: number;
  /** Webhook registrations and removals one treasury accepts per hour. */
  readonly webhookChangesPerTreasuryPerHour: number;
  /** How far a webhook proof's time may differ from the pool's clock, in seconds. */
  readonly webhookProofSkewSeconds: number;
  /** Deliveries sent at the same moment by one pool process. */
  readonly deliveryConcurrency: number;
  /** Treasuries this pool keeps books for; past it new registrations are refused. */
  readonly maxTreasuries: number;
  /** Books one address may have registered at the same time. */
  readonly booksPerAddress: number;
  /** New treasuries one address may register per hour. */
  readonly registrationsPerIpPerHour: number;
  /** How long a built statement is reused, in seconds. */
  readonly statementCacheSeconds: number;
  /** Treasuries brought up to date at each pass of the indexer. */
  readonly syncBatch: number;
  /** Seconds between two syncs of one treasury. */
  readonly syncEverySeconds: number;
}

export const DEFAULT_LIMITS: RuntimeLimits = {
  writesPerIpPerMinute: 120,
  readsPerIpPerMinute: 1200,
  createsPerTreasuryPerHour: 20,
  createsPerCreatorPerHour: 20,
  openPerTreasury: POOL_LIMITS.openPerTreasury,
  createsPerIpPerHour: 60,
  createsGlobalPerHour: 3000,
  maxProposals: 50_000,
  hintsPerIpPerMinute: 20,
  hintsPerProposalPerHour: 60,
  clockSkewSeconds: 600,
  refreshSeconds: 10,
  webhooksPerTreasury: 5,
  webhookChangesPerTreasuryPerHour: 20,
  webhookProofSkewSeconds: 600,
  deliveryConcurrency: 4,
  maxTreasuries: 500,
  booksPerAddress: 25,
  registrationsPerIpPerHour: 20,
  statementCacheSeconds: 10,
  syncBatch: 5,
  syncEverySeconds: 20,
};

export interface PoolOptions {
  readonly store: PoolStore;
  readonly chain: PoolChain;
  /** Where the books read from. Without it the pool serves no books. */
  readonly books?: PoolBooks;
  /** Unix seconds. */
  readonly now?: () => number;
  /**
   * How many reverse proxies stand in front of the pool and append to X-Forwarded-For. With 0 (the
   * default) the header is ignored. With n, the client is the entry n places from the right, so
   * entries a client forges on the left are never believed.
   */
  readonly trustedProxyHops?: number;
  /**
   * Name of a header the hosting edge sets to the one client address (x-real-ip on Railway). It is
   * used before X-Forwarded-For. Set it only where the edge overwrites any copy a client sends.
   */
  readonly clientIpHeader?: string;
  /** Origins that may send writes from a browser. Reads are open to every origin. */
  readonly allowedOrigins?: readonly string[];
  /** Include the forwarding headers the pool received in the health answer (for checking a proxy setup). */
  readonly debugHeaders?: boolean;
  readonly limits?: Partial<RuntimeLimits>;
  /**
   * Allow a webhook receiver on the loopback address over plain http. For the live check only: off by
   * default, and the command line refuses to turn it on for a hosted pool.
   */
  readonly allowLoopbackWebhooks?: boolean;
  /** Replace DNS and the outgoing request (tests). The default resolves and sends for real. */
  readonly webhookIo?: WebhookIo;
  /**
   * Where a message may link to a proposal, with `{id}` for the proposal id and `{treasury}` for the
   * treasury address. Empty by default: there is no page to link to until a web app serves one. A
   * transaction event always links to the public explorer, which exists.
   */
  readonly linkTemplate?: string;
  /** Send deliveries soon after a change (default). Off in tests that drive `deliver()` themselves. */
  readonly autoDeliver?: boolean;
  /** The pool's own public address, used only as the feed's own link. */
  readonly publicUrl?: string;
  /** A proposal that ended without any approval is deleted this long after its last change. */
  readonly retentionSeconds?: number;
  /**
   * A secret that keys the hash of the address a book was registered from (never stored in clear), so
   * books per address can be counted across restarts. Random per process when not given.
   */
  readonly registrantSalt?: string;
}

export interface RequestContext {
  /** The peer address, when the transport knows it. */
  readonly ip?: string;
}

/** Everything the routes share. Built once by createPool. */
export interface PoolContext {
  readonly store: PoolStore;
  readonly chain: PoolChain;
  readonly books: PoolBooks | undefined;
  readonly now: () => number;
  readonly lim: RuntimeLimits;
  readonly retention: number;
  readonly trustedHops: number;
  readonly clientIpHeader: string | undefined;
  readonly allowedOrigins: readonly string[];
  readonly debugHeaders: boolean;
  readonly allowLoopbackWebhooks: boolean;
  readonly webhookIo: WebhookIo | undefined;
  readonly linkTemplate: string;
  readonly publicUrl: string;
  readonly registrantSalt: string;
  /** The latest ledger health last read, so the free health route does not reach the RPC every time. */
  healthLedger?: { ledger: number; at: number };
  /** Ask for the delivery queue to be looked at soon. Set by createPool; does nothing before. */
  kick: () => void;
  /** Ask for the indexer to run soon (after a registration). Set by createPool. */
  wake: () => void;
  /** Statements built lately, reused for a few seconds. */
  readonly statements: Map<string, { at: number; body: string }>;
  readonly limiters: {
    readonly writes: RateLimiter;
    readonly reads: RateLimiter;
    readonly createsByTreasury: RateLimiter;
    readonly createsByCreator: RateLimiter;
    readonly createsByIp: RateLimiter;
    readonly createsGlobal: RateLimiter;
    readonly hintsByIp: RateLimiter;
    readonly hintsByProposal: RateLimiter;
    readonly webhookChanges: RateLimiter;
    readonly registrations: RateLimiter;
  };
  /** When each proposal was last checked against the chain, for the refresh throttle. */
  readonly refreshed: Map<string, number>;
  /** When the pool last searched the chain for a consumed chunk's transaction, by proposal and chunk. */
  readonly located: Map<string, number>;
  /** Hashes already given as hints, by proposal, chunk and hash, so asking again does not spend the proposal's budget. */
  readonly hinted: Map<string, number>;
}

export function makeContext(opts: PoolOptions): PoolContext {
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const lim: RuntimeLimits = { ...DEFAULT_LIMITS, ...opts.limits };
  return {
    store: opts.store,
    chain: opts.chain,
    books: opts.books,
    now,
    lim,
    retention: opts.retentionSeconds ?? 30 * 24 * 3600,
    trustedHops: opts.trustedProxyHops ?? 0,
    clientIpHeader: opts.clientIpHeader?.toLowerCase(),
    allowedOrigins: opts.allowedOrigins ?? DEFAULT_ALLOWED_ORIGINS,
    debugHeaders: opts.debugHeaders ?? false,
    allowLoopbackWebhooks: opts.allowLoopbackWebhooks ?? false,
    webhookIo: opts.webhookIo,
    linkTemplate: opts.linkTemplate ?? "",
    publicUrl: (opts.publicUrl ?? "").replace(/\/+$/, ""),
    registrantSalt: opts.registrantSalt ?? randomBytes(16).toString("hex"),
    kick: () => {},
    wake: () => {},
    statements: new Map(),
    limiters: {
      writes: new RateLimiter(lim.writesPerIpPerMinute, 60, now),
      reads: new RateLimiter(lim.readsPerIpPerMinute, 60, now),
      createsByTreasury: new RateLimiter(lim.createsPerTreasuryPerHour, 3600, now),
      createsByCreator: new RateLimiter(lim.createsPerCreatorPerHour, 3600, now),
      createsByIp: new RateLimiter(lim.createsPerIpPerHour, 3600, now),
      createsGlobal: new RateLimiter(lim.createsGlobalPerHour, 3600, now),
      hintsByIp: new RateLimiter(lim.hintsPerIpPerMinute, 60, now),
      hintsByProposal: new RateLimiter(lim.hintsPerProposalPerHour, 3600, now),
      webhookChanges: new RateLimiter(lim.webhookChangesPerTreasuryPerHour, 3600, now),
      registrations: new RateLimiter(lim.registrationsPerIpPerHour, 3600, now),
    },
    refreshed: new Map(),
    located: new Map(),
    hinted: new Map(),
  };
}

/** Count one hit against a limiter and refuse with a plain message when it is over. */
export function limited(r: ReturnType<RateLimiter["hit"]>, what: string): void {
  if (!r.ok) {
    throw new PoolError("rate_limited", `Too many ${what}. Try again in ${r.retryAfter} seconds.`, {
      retryAfter: r.retryAfter,
    });
  }
}

/** Run a network read; any failure becomes "chain_unavailable" and changes nothing. */
export async function chainCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof PoolError) throw e;
    throw new PoolError(
      "chain_unavailable",
      "The network could not be read just now, so nothing was changed. Try again in a moment.",
    );
  }
}

export const viewOf = (ctx: PoolContext, s: StoredProposal, ledger?: number): PoolProposal => ({
  proposal: s.proposal,
  proof: s.proof,
  version: s.version,
  number: s.number,
  serverTime: ctx.now(),
  ...(ledger === undefined ? {} : { ledger }),
});

/** Read, modify and write with compare and swap; a lost race reloads and tries again. */
export async function mutate(
  ctx: PoolContext,
  id: string,
  fn: (s: StoredProposal) => Promise<Proposal | undefined>,
  infoOf?: (next: Proposal) => EventInfo,
): Promise<StoredProposal> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const s = await ctx.store.get(id);
    if (!s) return fail("not_found", "No proposal has this id.");
    const next = await fn(s);
    if (next === undefined) return s;
    const at = ctx.now();
    try {
      const version = await ctx.store.put(
        { proposal: next, proof: s.proof, updatedAt: at },
        s.version,
        infoOf?.(next),
      );
      ctx.kick();
      return { ...s, proposal: next, version, updatedAt: at };
    } catch (e) {
      if (!(e instanceof StoreConflict)) throw e;
    }
  }
  return fail("wrong_state", "The proposal is being changed by others right now. Try again.");
}

export const sameProposal = (a: Proposal, b: Proposal): boolean =>
  canonicalJson(a) === canonicalJson(b);
