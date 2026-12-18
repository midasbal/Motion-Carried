import { syncBook } from "@motion-carried/indexer";
import type { PoolContext } from "./context.js";

export interface IndexResult {
  readonly synced: number;
  readonly failed: number;
}

/**
 * One pass of the indexer: the treasuries that have gone longest without a read are brought up to
 * date, a few at a time. Never overlaps itself. A treasury that fails keeps its error and is tried
 * again on the next pass; nothing is skipped silently.
 */
export function makeIndexer(ctx: PoolContext): () => Promise<IndexResult> {
  let running: Promise<IndexResult> | undefined;
  async function pass(): Promise<IndexResult> {
    const books = ctx.books;
    if (!books) return { synced: 0, failed: 0 };
    const due = (await ctx.store.listBooks(Math.max(1, ctx.lim.syncBatch * 4)))
      .filter((b) => ctx.now() - b.lastSyncAt >= ctx.lim.syncEverySeconds)
      .slice(0, ctx.lim.syncBatch);
    let synced = 0;
    let failed = 0;
    for (const b of due) {
      const next = await syncBook(books.env, ctx.store, b);
      if (next.lastError !== undefined && next.lastError !== b.lastError) {
        console.error(`books ${next.registration.treasury}: ${next.lastError}`);
      }
      if (next.lastError === undefined) synced += 1;
      else failed += 1;
    }
    return { synced, failed };
  }
  return () => {
    running ??= pass().finally(() => {
      running = undefined;
    });
    return running;
  };
}
