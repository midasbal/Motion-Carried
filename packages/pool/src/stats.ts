import type { PoolContext } from "./context.js";

/** What the pool holds and how close that is to its limits. */
export interface PoolStats {
  readonly proposals: number;
  readonly open: number;
  readonly books: number | undefined;
  readonly databaseBytes: number | undefined;
  /** Plain sentences for an operator; empty while the pool is well inside its limits. */
  readonly alerts: readonly string[];
}

/** How long a measurement is reused: counting rows is cheap, but not on every call to a free route. */
const REUSE_SECONDS = 30;

const percent = (part: number, whole: number): number => Math.round((part / whole) * 100);
const size = (bytes: number): string =>
  bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1)} MiB`
    : `${Math.round(bytes / 1024)} KiB`;

/** Measure the store and judge it against the limits. */
export async function measure(ctx: PoolContext): Promise<PoolStats> {
  const [counts, footprint, books] = await Promise.all([
    ctx.store.stats(),
    ctx.store.footprint(),
    ctx.books ? ctx.store.countBooks() : Promise.resolve(undefined),
  ]);
  const { lim } = ctx;
  const alerts: string[] = [];
  if (counts.proposals >= lim.alertFraction * lim.maxProposals) {
    alerts.push(
      `The pool holds ${counts.proposals} of at most ${lim.maxProposals} proposals (${percent(counts.proposals, lim.maxProposals)} percent). At the ceiling no new proposal is accepted.`,
    );
  }
  if (books !== undefined && books >= lim.alertFraction * lim.maxTreasuries) {
    alerts.push(
      `The pool keeps books for ${books} of at most ${lim.maxTreasuries} treasuries (${percent(books, lim.maxTreasuries)} percent). At the ceiling no new treasury is accepted until books are released, and smart books with history are kept: raise POOL_MAX_TREASURIES.`,
    );
  }
  if (footprint.databaseBytes !== undefined && footprint.databaseBytes > lim.alertDatabaseBytes) {
    alerts.push(
      `The database is ${size(footprint.databaseBytes)}, over the alert size of ${size(lim.alertDatabaseBytes)}.`,
    );
  }
  if (footprint.largestProposalBytes > lim.alertProposalBytes) {
    alerts.push(
      `One stored proposal is ${size(footprint.largestProposalBytes)}, over the alert size of ${size(lim.alertProposalBytes)}.`,
    );
  }
  alerts.push(...(ctx.chain.notes?.(ctx.now()) ?? []));
  return {
    proposals: counts.proposals,
    open: counts.open,
    books,
    databaseBytes: footprint.databaseBytes,
    alerts,
  };
}

/** The latest measurement, taken again when it is older than half a minute. */
export async function poolStats(ctx: PoolContext): Promise<PoolStats> {
  const t = ctx.now();
  if (ctx.stats && t - ctx.stats.at < REUSE_SECONDS) return ctx.stats.value;
  const value = await measure(ctx);
  ctx.stats = { at: t, value };
  return value;
}
