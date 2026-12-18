import { syncBook } from "@motion-carried/indexer";
import type { PoolContext } from "./context.js";

export interface IndexResult {
  readonly synced: number;
  readonly failed: number;
}

/** The longest one treasury's sync may take before the pass stops waiting for it, in seconds. */
const BOOK_TIMEOUT = 90;

/**
 * One pass of the indexer: the treasuries that have gone longest without a read are brought up to
 * date, a few at a time and all at once, each with its own time limit, so one busy account cannot
 * hold up the rest. A treasury is never synced twice at the same moment: one that is still being
 * read when the next pass starts is skipped, not started again. A treasury that fails keeps its
 * error and is tried again on the next pass; nothing is skipped silently.
 */
export function makeIndexer(ctx: PoolContext): () => Promise<IndexResult> {
  let running: Promise<IndexResult> | undefined;
  const inFlight = new Set<string>();
  async function pass(): Promise<IndexResult> {
    const books = ctx.books;
    if (!books) return { synced: 0, failed: 0 };
    const due = (await ctx.store.listBooks(Math.max(1, ctx.lim.syncBatch * 4)))
      .filter((b) => ctx.now() - b.lastSyncAt >= ctx.lim.syncEverySeconds)
      .filter((b) => !inFlight.has(`${b.registration.network}:${b.registration.treasury}`))
      .slice(0, ctx.lim.syncBatch);
    const one = async (b: (typeof due)[number]): Promise<boolean> => {
      const key = `${b.registration.network}:${b.registration.treasury}`;
      inFlight.add(key);
      const work = syncBook(books.env, ctx.store, b).finally(() => inFlight.delete(key));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<"late">((r) => {
        timer = setTimeout(() => r("late"), BOOK_TIMEOUT * 1000);
        timer.unref();
      });
      try {
        const next = await Promise.race([work, limit]);
        if (next === "late") {
          console.error(`books ${b.registration.treasury}: still reading after ${BOOK_TIMEOUT} s`);
          return false;
        }
        if (next.lastError !== undefined && next.lastError !== b.lastError) {
          console.error(`books ${next.registration.treasury}: ${next.lastError}`);
        }
        return next.lastError === undefined;
      } finally {
        clearTimeout(timer);
      }
    };
    const results = await Promise.all(due.map(one));
    const synced = results.filter(Boolean).length;
    return { synced, failed: results.length - synced };
  }
  return () => {
    running ??= pass().finally(() => {
      running = undefined;
    });
    return running;
  };
}
