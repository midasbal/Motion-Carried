import { MAX_CLASSIC_LIFETIME_SECONDS, POOL_LIMITS } from "@motion-carried/core";

/**
 * Every number that bounds the pool, in one place. `RuntimeLimits` can be changed per pool (tests and
 * operators); `FIXED` is what the code relies on and is not a setting.
 */
export interface RuntimeLimits {
  readonly writesPerIpPerMinute: number;
  readonly readsPerIpPerMinute: number;
  /** Reads that cost the pool a chain read or a long build (a statement, a transaction lookup, a proposal refreshed from the chain), per address per minute. */
  readonly expensiveReadsPerIpPerMinute: number;
  /** Writes one address may send per minute whose proof is by a key that is not a signer; past it every write from that address is refused for the rest of the minute, before the pool reads the network for it. */
  readonly strangerProofsPerIpPerMinute: number;
  /** Chain reads the pool spends on public GET requests, all addresses together, per minute. */
  readonly publicChainReadsPerMinute: number;
  /** Chain reads the pool spends on the first look of signed changes (a proposal, an approval, a cancel, access, a book), all addresses together, per minute. */
  readonly writeChainReadsPerMinute: number;
  readonly createsPerTreasuryPerHour: number;
  /** New proposals one creator may add per hour, across treasuries. */
  readonly createsPerCreatorPerHour: number;
  readonly openPerTreasury: number;
  /** Proposals one treasury may have stored at once, ended ones included, until they are cleared. */
  readonly storedPerTreasury: number;
  /** New proposals one address may add per hour, across treasuries and signers. */
  readonly createsPerIpPerHour: number;
  /** New proposals the whole pool accepts per hour. */
  readonly createsGlobalPerHour: number;
  /** Proposals the pool keeps in total; past it creation is refused until the sweep clears old ones. */
  readonly maxProposals: number;
  /** The share of `maxProposals` kept for treasuries that have paid something or have books here: past the rest, a treasury with neither is refused, so strangers cannot fill the pool for everyone. */
  readonly reservedShare: number;
  /** Execution hints one address may send per minute. */
  readonly hintsPerIpPerMinute: number;
  /** New execution hints (a proposal, chunk and hash not asked about yet) the whole pool answers per minute, each of which costs a read of the network. */
  readonly hintsGlobalPerMinute: number;
  /** The share of each pool wide budget (signed changes, new proposals, hints) kept for treasuries the pool already has a reason to keep: one that paid something or has books here. */
  readonly knownLaneShare: number;
  /** New book registrations the whole pool accepts per hour. */
  readonly registrationsGlobalPerHour: number;
  /** New execution hints one address may send for one proposal per hour. */
  readonly hintsPerProposalPerHour: number;
  /** How far a draft's createdAt may differ from the pool's clock, in seconds. */
  readonly clockSkewSeconds: number;
  /** How often one proposal is checked against the chain on reads, in seconds. */
  readonly refreshSeconds: number;
  /** The longest a read of an open proposal waits for the pool's own look at the chain, in seconds; past it the stored copy is answered and the look finishes on its own. */
  readonly refreshWaitSeconds: number;
  /** Webhooks one treasury may have, active or not. */
  readonly webhooksPerTreasury: number;
  /** Webhook registrations and removals one treasury accepts per hour. */
  readonly webhookChangesPerTreasuryPerHour: number;
  /** Treasuries that may have private reads on at once; past it turning them on is refused. */
  readonly privateTreasuries: number;
  /** Read tokens one treasury may have active (not revoked, not expired). */
  readonly readTokensPerTreasury: number;
  /** How far a webhook proof's time may differ from the pool's clock, in seconds. */
  readonly webhookProofSkewSeconds: number;
  /** Deliveries sent at the same moment by one pool process. */
  readonly deliveryConcurrency: number;
  /** Treasuries this pool keeps books for; past it new registrations are refused. */
  readonly maxTreasuries: number;
  /** Books one address may have in use at the same time. */
  readonly booksPerAddress: number;
  /** New treasuries one address may register per hour. */
  readonly registrationsPerIpPerHour: number;
  /** The most movements a book may hold for the pool to build its statement; past it the statement is built on the machine that asks. */
  readonly statementMovements: number;
  /** How long a built statement is reused, in seconds. */
  readonly statementCacheSeconds: number;
  /** How many statements may be built at the same moment; a new build past it is put off (a stored one is served, or the asker is told to wait). */
  readonly statementBuildsAtOnce: number;
  /** The most built statements may weigh together, in bytes; the oldest are dropped first. */
  readonly statementCacheBytes: number;
  /** How long an old statement may still be served when the chain cannot be read to build a new one, in seconds. */
  readonly statementStaleSeconds: number;
  /** Treasuries brought up to date at each pass of the indexer. */
  readonly syncBatch: number;
  /** Seconds between two syncs of one treasury. */
  readonly syncEverySeconds: number;
  /** The longest one sweep pass over open proposals may run, in seconds; it resumes where it stopped. */
  readonly sweepSeconds: number;
  /** The health route warns when proposals or books reach this share of their ceiling. */
  readonly alertFraction: number;
  /** The health route warns when the database is larger than this, in bytes. */
  readonly alertDatabaseBytes: number;
  /** The database size, in bytes, at which new proposals are refused (the last share of it, `reservedShare`, is kept for treasuries the pool has a reason to keep). Proposals are counted too, but a few very large ones weigh more than many small ones. */
  readonly maxDatabaseBytes: number;
  /** The health route warns when one stored proposal is larger than this, in bytes. */
  readonly alertProposalBytes: number;
}

export const DEFAULT_LIMITS: RuntimeLimits = {
  writesPerIpPerMinute: 120,
  readsPerIpPerMinute: 1200,
  expensiveReadsPerIpPerMinute: 30,
  strangerProofsPerIpPerMinute: 10,
  publicChainReadsPerMinute: 300,
  writeChainReadsPerMinute: 600,
  createsPerTreasuryPerHour: 20,
  createsPerCreatorPerHour: 20,
  openPerTreasury: POOL_LIMITS.openPerTreasury,
  storedPerTreasury: 500,
  createsPerIpPerHour: 60,
  createsGlobalPerHour: 3000,
  maxProposals: 50_000,
  reservedShare: 0.2,
  hintsPerIpPerMinute: 20,
  hintsGlobalPerMinute: 300,
  knownLaneShare: 0.25,
  registrationsGlobalPerHour: 300,
  hintsPerProposalPerHour: 60,
  clockSkewSeconds: 600,
  refreshSeconds: 10,
  refreshWaitSeconds: 6,
  webhooksPerTreasury: 5,
  webhookChangesPerTreasuryPerHour: 20,
  privateTreasuries: 2000,
  readTokensPerTreasury: 50,
  webhookProofSkewSeconds: 600,
  deliveryConcurrency: 4,
  maxTreasuries: 500,
  booksPerAddress: 25,
  registrationsPerIpPerHour: 20,
  statementMovements: 30_000,
  statementCacheSeconds: 10,
  statementBuildsAtOnce: 4,
  statementCacheBytes: 32 * 1024 * 1024,
  statementStaleSeconds: 3600,
  syncBatch: 5,
  syncEverySeconds: 20,
  sweepSeconds: 45,
  alertFraction: 0.8,
  alertDatabaseBytes: 1024 * 1024 * 1024,
  maxDatabaseBytes: 2 * 1024 * 1024 * 1024,
  alertProposalBytes: 1024 * 1024,
};

/** How long data is kept, in seconds: ended proposals that never paid, and books nobody has used. */
export const DEFAULT_RETENTION_SECONDS = 30 * 24 * 3600;
export const DEFAULT_IDLE_BOOK_SECONDS = 30 * 24 * 3600;

export const FIXED = {
  /** Active hooks one receiver may have across all treasuries, so the pool cannot be aimed at one host from many treasuries. Shared receivers (a chat service) are one host for many teams, so one treasury's share is small and the ceiling for all of them is a little higher than a single receiver should be sent to. */
  webhooksPerHost: 20,
  /** Active hooks one treasury may point at one receiver. */
  webhooksPerHostPerTreasury: 2,
  /** Open proposals one sweep step reads at a time. */
  sweepPage: 100,
  /** How often the pool searches the chain for a consumed chunk's transaction, per chunk, in seconds. */
  locateEverySeconds: 60,
  /** The longest one treasury's sync may take before the indexer pass stops waiting for it, in seconds. */
  bookTimeoutSeconds: 90,
  /** A classic proposal expires at most this far ahead, in seconds. */
  maxClassicLifetimeSeconds: MAX_CLASSIC_LIFETIME_SECONDS,
  /** Most characters the free-form headroom list of one proposal may take, in its JSON form. */
  maxHeadroomJson: 20_000,
  /** Deliveries taken from the queue at once, and how many such takes one run makes. */
  deliveryBatch: 16,
  deliveryRounds: 4,
  /** How long a stored delivery is leased to one attempt, in seconds. */
  deliveryLeaseSeconds: 60,
  /** How long one request may take end to end, and how long its headers may take, in seconds. */
  requestTimeoutSeconds: 30,
  headersTimeoutSeconds: 15,
  /** How long a check that a token's issuer is still a signer is reused, in seconds. */
  readTokenRecheckSeconds: 300,
  /** How long the last good check of an issuer is trusted when the chain cannot be read, in seconds, counted from when it was made. */
  readTokenGraceSeconds: 3600,
  /** A token is deleted this long after it expired, in seconds (until then it still lists as expired or revoked). */
  readTokenKeepSeconds: 7 * 86400,
  /** How long the answer to "is this treasury private" is reused in one process, in seconds. */
  privateCacheSeconds: 5,
  /** Active read tokens the sweep re-checks at a time. */
  readTokenPage: 200,
  /** A book's last-active time is refreshed at most this often, in seconds. */
  bookTouchSeconds: 3600,
} as const;

/** Fixed-window counter per key, in memory. Right for one always-on process. */
export class RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowSeconds: number,
    private readonly now: () => number,
    private readonly maxKeys = 20_000,
  ) {}

  /** Count one request for `key`, or `cost` of them for a request that costs more. `retryAfter` is in whole seconds. */
  hit(key: string, cost = 1): { ok: true } | { ok: false; retryAfter: number } {
    const t = this.now();
    const w = this.windows.get(key);
    if (!w || t - w.start >= this.windowSeconds) {
      this.makeRoom(key);
      if (this.windows.size >= this.maxKeys) {
        // Every place is held by a key that is stopped right now. None of them is lifted to make
        // room: this request goes through uncounted, which is no worse than a pool with no limit.
        return { ok: true };
      }
      this.windows.delete(key);
      this.windows.set(key, { start: t, count: cost });
      return { ok: true };
    }
    if (w.count >= this.limit) {
      return { ok: false, retryAfter: Math.max(1, this.windowSeconds - (t - w.start)) };
    }
    w.count += cost;
    return { ok: true };
  }

  /**
   * Forget windows until there is room for one more. Windows that have ended and windows that have
   * not stopped their key go first (the oldest first); a window that has used up its count and is
   * still running is never forgotten, so flooding the table with new keys cannot lift a block.
   */
  private makeRoom(incoming: string): void {
    const t = this.now();
    while (this.windows.size >= this.maxKeys) {
      let victim: string | undefined;
      for (const [k, w] of this.windows) {
        const stopped = t - w.start < this.windowSeconds && w.count >= this.limit;
        if (!stopped && k !== incoming) {
          victim = k;
          break;
        }
      }
      if (victim === undefined) return;
      this.windows.delete(victim);
    }
  }

  /** True when `key` has used up its count in the current window; counts nothing. */
  blocked(key: string): boolean {
    const w = this.windows.get(key);
    return w !== undefined && this.now() - w.start < this.windowSeconds && w.count >= this.limit;
  }

  /** The seconds until `key`'s window ends. */
  wait(key: string): number {
    const w = this.windows.get(key);
    return w ? Math.max(1, this.windowSeconds - (this.now() - w.start)) : 1;
  }

  /** Forget windows that have ended. */
  sweep(): void {
    const t = this.now();
    for (const [k, w] of this.windows)
      if (t - w.start >= this.windowSeconds) this.windows.delete(k);
  }
}

/**
 * One budget for the whole pool in two lanes. Anyone may spend the shared lane; a treasury the pool
 * already has a reason to keep (it paid something, or it has books here) may also spend the
 * reserved lane, so a crowd of strangers who use up the shared lane cannot shut those treasuries out.
 */
export class LanedBudget {
  private readonly shared: RateLimiter;
  private readonly reserved: RateLimiter;
  private readonly hasReserved: boolean;

  constructor(limit: number, windowSeconds: number, now: () => number, reservedShare: number) {
    // A budget too small to split has no reserved lane: every request spends the one budget.
    const reserved = limit >= 8 ? Math.max(1, Math.round(limit * reservedShare)) : 0;
    this.shared = new RateLimiter(Math.max(1, limit - reserved), windowSeconds, now);
    this.reserved = new RateLimiter(Math.max(1, reserved), windowSeconds, now);
    this.hasReserved = reserved > 0;
  }

  /** Forget windows that have ended. */
  sweep(): void {
    this.shared.sweep();
    this.reserved.sweep();
  }

  hit(known: boolean): { ok: true } | { ok: false; retryAfter: number } {
    const first = this.shared.hit("all");
    if (first.ok || !known || !this.hasReserved) return first;
    const second = this.reserved.hit("all");
    return second.ok ? second : first;
  }
}
