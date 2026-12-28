import { randomBytes } from "node:crypto";
import {
  AccountNotFound,
  ArchivedEntryError,
  canonicalJson,
  DEFAULT_ALLOWED_ORIGINS,
  isTransient,
  type NetworkName,
  PoolError,
  type PoolProposal,
  type Proposal,
} from "@motion-carried/core";
import { BodyCache } from "./body-cache.js";
import type { PoolBooks } from "./books.js";
import { notASmartAccount, type PoolChain } from "./chain.js";
import type { EventInfo } from "./events.js";
import {
  DEFAULT_IDLE_BOOK_SECONDS,
  DEFAULT_LIMITS,
  DEFAULT_RETENTION_SECONDS,
  FIXED,
  LanedBudget,
  RateLimiter,
  type RuntimeLimits,
} from "./limits.js";
import { fail } from "./respond.js";
import type { WebhookIo } from "./ssrf.js";
import type { PoolStats } from "./stats.js";
import { type PoolStore, StoreConflict, type StoredProposal } from "./store.js";
import { TtlMap } from "./ttl-map.js";

/** About eleven seconds: longer than a node is ever late when it is working. */
const NEW_TREASURY_PAUSES_MS: readonly number[] = [500, 1000, 2000, 3000, 4000];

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
  /** A proposal that ended without paying anything is deleted this long after its last change. */
  readonly retentionSeconds?: number;
  /** A book nobody has read, registered again or seen new movements for this long is released. */
  readonly idleBookSeconds?: number;
  /** How the pool waits for its node to show a treasury made moments ago; a test passes none. */
  readonly newTreasuryPausesMs?: readonly number[];
  /** The commit the pool was built from, shown by the health route. */
  readonly build?: string;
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
  readonly idleBookSeconds: number;
  readonly newTreasuryPausesMs: readonly number[];
  readonly build: string | undefined;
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
  healthLedger?: { ledger: number | undefined; at: number };
  /** The read of the latest ledger that is under way, shared by every health request that arrives meanwhile. */
  healthRead?: Promise<number | undefined>;
  /** Ask for the delivery queue to be looked at soon. Set by createPool; does nothing before. */
  kick: () => void;
  /** Ask for the indexer to run soon (after a registration). Set by createPool. */
  wake: () => void;
  /** Statements built lately, reused for a few seconds and served stale when the chain cannot be read. */
  readonly statements: BodyCache;
  /** Statements being built right now, so many requests for one book share a single build. */
  readonly statementBuilds: Map<string, Promise<string>>;
  /** What the health route last measured, so a free route does not measure on every call. */
  stats?: { at: number; value: PoolStats };
  readonly limiters: {
    readonly writes: RateLimiter;
    readonly reads: RateLimiter;
    readonly createsByTreasury: RateLimiter;
    readonly createsByCreator: RateLimiter;
    readonly createsByIp: RateLimiter;
    readonly createsGlobal: LanedBudget;
    readonly hintsByIp: RateLimiter;
    readonly hintsGlobal: LanedBudget;
    readonly registrationsGlobal: RateLimiter;
    readonly hintsByProposal: RateLimiter;
    readonly webhookChanges: RateLimiter;
    readonly registrations: RateLimiter;
    readonly writeChainReads: LanedBudget;
    readonly expensiveReads: RateLimiter;
    readonly publicChainReads: RateLimiter;
    readonly strangerProofs: RateLimiter;
  };
  /** When each proposal was last checked against the chain, for the refresh throttle. */
  readonly refreshed: TtlMap;
  /** When the pool last searched the chain for a consumed chunk's transaction, by proposal and chunk. */
  readonly located: TtlMap;
  /** When a book's last-active time was last written, so reading a book does not write to the database each time. */
  readonly touched: TtlMap;
  /** Whether a treasury has private reads on, by network and address, kept for a few seconds. */
  readonly privacy: TtlMap<boolean>;
  /** When each read token's issuer was last found to be a signer, by token id. Entries last as long as the grace period. */
  readonly issuerChecks: TtlMap;
  /** When a classic treasury's reading first did not show a read token's issuer, by token id; a second one later ends the token. */
  readonly issuerAbsent: TtlMap;
  /** Hashes already given as hints, by proposal, chunk and hash, so asking again does not spend the proposal's budget. */
  readonly hinted: TtlMap;
}

export { DEFAULT_LIMITS, type RuntimeLimits };

export function makeContext(opts: PoolOptions): PoolContext {
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const lim: RuntimeLimits = { ...DEFAULT_LIMITS, ...opts.limits };
  return {
    store: opts.store,
    chain: opts.chain,
    books: opts.books,
    now,
    lim,
    retention: opts.retentionSeconds ?? DEFAULT_RETENTION_SECONDS,
    idleBookSeconds: opts.idleBookSeconds ?? DEFAULT_IDLE_BOOK_SECONDS,
    newTreasuryPausesMs: opts.newTreasuryPausesMs ?? NEW_TREASURY_PAUSES_MS,
    build: opts.build,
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
    statements: new BodyCache(lim.statementCacheBytes, Math.max(200, lim.maxTreasuries)),
    statementBuilds: new Map(),
    limiters: {
      writes: new RateLimiter(lim.writesPerIpPerMinute, 60, now),
      reads: new RateLimiter(lim.readsPerIpPerMinute, 60, now),
      createsByTreasury: new RateLimiter(lim.createsPerTreasuryPerHour, 3600, now),
      createsByCreator: new RateLimiter(lim.createsPerCreatorPerHour, 3600, now),
      createsByIp: new RateLimiter(lim.createsPerIpPerHour, 3600, now),
      createsGlobal: new LanedBudget(lim.createsGlobalPerHour, 3600, now, lim.knownLaneShare),
      hintsByIp: new RateLimiter(lim.hintsPerIpPerMinute, 60, now),
      hintsGlobal: new LanedBudget(lim.hintsGlobalPerMinute, 60, now, lim.knownLaneShare),
      registrationsGlobal: new RateLimiter(lim.registrationsGlobalPerHour, 3600, now),
      hintsByProposal: new RateLimiter(lim.hintsPerProposalPerHour, 3600, now),
      webhookChanges: new RateLimiter(lim.webhookChangesPerTreasuryPerHour, 3600, now),
      registrations: new RateLimiter(lim.registrationsPerIpPerHour, 3600, now),
      writeChainReads: new LanedBudget(lim.writeChainReadsPerMinute, 60, now, lim.knownLaneShare),
      expensiveReads: new RateLimiter(lim.expensiveReadsPerIpPerMinute, 60, now),
      publicChainReads: new RateLimiter(lim.publicChainReadsPerMinute, 60, now),
      strangerProofs: new RateLimiter(lim.strangerProofsPerIpPerMinute, 60, now),
    },
    refreshed: new TtlMap(lim.refreshSeconds, 5000, now),
    located: new TtlMap(FIXED.locateEverySeconds, 5000, now),
    touched: new TtlMap(FIXED.bookTouchSeconds, Math.max(1000, lim.maxTreasuries * 2), now),
    hinted: new TtlMap(3600, 20_000, now),
    privacy: new TtlMap<boolean>(FIXED.privateCacheSeconds, 5000, now),
    issuerChecks: new TtlMap(FIXED.readTokenGraceSeconds, 20_000, now),
    issuerAbsent: new TtlMap(FIXED.readTokenGraceSeconds, 20_000, now),
  };
}

/**
 * Whether the pool already has a reason to keep a treasury: it has paid something through a
 * proposal here, or it has books here. Such a treasury may also spend the reserved lane of each
 * pool wide budget. Two small reads of the pool's own store, never of the network.
 */
export async function treasuryKnown(
  ctx: PoolContext,
  network: NetworkName,
  treasury: string,
): Promise<boolean> {
  return (
    (await ctx.store.countPaid(network, treasury)) > 0 ||
    (await ctx.store.getBook(network, treasury)) !== undefined
  );
}

/**
 * The treasury's state as a signed change needs it. A reading the pool already holds costs the
 * network nothing and spends nothing. A new reading costs the pool's public node a call, and an
 * address by address limit is easy to spread over many addresses, so one budget for everyone
 * together is spent first, in two lanes: treasuries the pool already keeps may spend the reserved
 * lane too, so strangers who use up the shared one cannot lock them out. When it is gone the change
 * is asked to wait; reads of what the pool already stores are not touched.
 */
export async function stateForWrite(
  ctx: PoolContext,
  kind: Parameters<PoolContext["chain"]["state"]>[0],
  treasury: string,
): ReturnType<PoolContext["chain"]["state"]> {
  if (!ctx.chain.cached?.(kind, treasury)) {
    const known = await treasuryKnown(ctx, ctx.chain.network.name, treasury);
    limited(ctx.limiters.writeChainReads.hit(known), "signed changes to treasuries from everyone");
  }
  return chainCall(() => ctx.chain.state(kind, treasury));
}

export function limited(r: ReturnType<RateLimiter["hit"]>, what: string): void {
  if (!r.ok) {
    throw new PoolError("rate_limited", `Too many ${what}. Try again in ${r.retryAfter} seconds.`, {
      retryAfter: r.retryAfter,
    });
  }
}

/**
 * Run a network read and say plainly what went wrong. Only a network that cannot be read is
 * "unavailable" (try again in a moment); an account that does not exist, a treasury whose entries
 * were archived and any failure of the pool's own are different problems with different answers.
 * Nothing is changed by a failed read.
 */
/**
 * "Nothing is at this address": the network has no such account. It is a `not_found` like any other,
 * and tells the caller the same, but the pool also knows who asked about an address that does not
 * exist, so that a caller who keeps sending changes for such addresses is slowed like one who keeps
 * sending keys that are not signers.
 */
export class UnknownAddress extends PoolError {}

export async function chainCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof PoolError) throw e;
    if (e instanceof AccountNotFound) throw new UnknownAddress("not_found", e.message);
    // A contract that does not answer as a smart account has no rules to read: the address is wrong, not the pool.
    if (notASmartAccount(e)) {
      throw new PoolError(
        "not_found",
        `This address is a contract, but it does not answer as a smart account this pool can read (${e.fn} was refused), so nothing was changed.`,
      );
    }
    if (e instanceof ArchivedEntryError) {
      throw new PoolError("wrong_state", e.message, {
        restoreFee: e.restoreFee,
        restoreCommand: e.restoreCommand,
      });
    }
    if (isTransient(e)) {
      throw new PoolError(
        "chain_unavailable",
        "The network could not be read just now, so nothing was changed. Try again in a moment.",
      );
    }
    console.error(
      "pool: a network read failed:",
      e instanceof Error ? `${e.name}: ${e.message}\n${e.stack ?? ""}` : String(e),
    );
    throw new PoolError(
      "internal",
      "The pool could not read the network and does not know why. Nothing was changed; the operator's log has the cause.",
    );
  }
}

/**
 * A public read that costs the pool a chain read or a long build: one small budget per address and
 * one for every address together. False when either is spent; the caller then serves what it has
 * stored, or says to wait.
 */
export function chainReadAllowed(ctx: PoolContext, ip: string, cost = 1): boolean {
  return (
    ctx.limiters.expensiveReads.hit(ip, cost).ok &&
    ctx.limiters.publicChainReads.hit("all", cost).ok
  );
}

/**
 * What refreshing a proposal from the chain costs in budget units: one for the treasury read and the
 * nonce read (a single call whatever the number of chunks), and one more for every ten chunks that
 * have not run, since each consumed one may need its transaction looked up.
 */
export function refreshCost(p: { readonly chunks: readonly { readonly state: string }[] }): number {
  const open = p.chunks.filter((c) => c.state !== "executed").length;
  return 1 + Math.min(9, Math.floor(open / 10));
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

/**
 * The words to give a caller whose input failed a check. A refusal that the product wrote itself (a
 * plain `Error` thrown with a sentence) is passed on, trimmed and on one line; anything else (a
 * `TypeError` from reading a field that is not there, an XDR reader's complaint, a value that is not
 * an error at all) is the platform's text about the pool's own code and is never shown. The caller
 * gets `fallback`, a sentence that says what to check.
 */
export function refusalText(e: unknown, fallback: string): string {
  if (e instanceof Error && e.constructor === Error) {
    const one = e.message.replace(/\s+/g, " ").trim().replace(/[.]+$/, "");
    if (one.length > 0 && one.length <= 300) return one;
  }
  return fallback;
}
