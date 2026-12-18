import type { PoolContext } from "./context.js";
import { refresh } from "./refresh.js";
import type { OpenCursor } from "./store.js";

const PAGE = 100;

export interface SweepResult {
  readonly checked: number;
  readonly deleted: number;
  /** True when another sweep was already running and this call did nothing. */
  readonly skipped?: boolean;
}

/**
 * Check every open proposal against the chain, a page at a time, then delete proposals that ended
 * without any approval and are older than the retention period. Executed proposals and any proposal
 * that ever received an approval are kept. Never overlaps itself.
 */
export function makeSweep(ctx: PoolContext): () => Promise<SweepResult> {
  let running = false;
  return async () => {
    if (running) return { checked: 0, deleted: 0, skipped: true };
    running = true;
    try {
      let checked = 0;
      let after: OpenCursor | undefined;
      for (;;) {
        const page = await ctx.store.listOpen(PAGE, after);
        if (page.length === 0) break;
        for (const s of page) {
          try {
            await refresh(ctx, s, true);
          } catch (e) {
            console.error(
              "sweep: one proposal could not be checked:",
              e instanceof Error ? e.message : String(e),
            );
          }
          checked += 1;
        }
        const last = page[page.length - 1];
        if (!last || page.length < PAGE) break;
        after = { updatedAt: last.updatedAt, id: last.proposal.id };
      }
      for (const l of Object.values(ctx.limiters)) l.sweep();
      const deleted = await ctx.store.pruneUnapproved(ctx.now() - ctx.retention);
      return { checked, deleted };
    } finally {
      running = false;
    }
  };
}
