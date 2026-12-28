import { recheckIssuers } from "./auth.js";
import type { PoolContext } from "./context.js";
import { FIXED } from "./limits.js";
import { refresh } from "./refresh.js";
import { measure } from "./stats.js";
import type { OpenCursor, ReadTokenCursor } from "./store.js";

export interface SweepResult {
  readonly checked: number;
  /** Proposals that ended without paying anything and were deleted after the retention period. */
  readonly deleted: number;
  /** Books nobody used for the idle period, released. */
  readonly released: number;
  /** Read tokens revoked because the signer who issued them is no longer a signer. */
  readonly revokedTokens: number;
  /** True when the time limit stopped the pass before every open proposal was checked; the next pass resumes. */
  readonly partial?: boolean;
  /** True when another sweep was already running and this call did nothing. */
  readonly skipped?: boolean;
}

/**
 * One pass of housekeeping. Order matters: what is old is deleted first, each in one statement, so a
 * long pass over open proposals can never keep the pool from clearing space. Then the open proposals
 * are checked against the chain, a page at a time, for at most `sweepSeconds`, and the next pass
 * resumes after the last one checked (a restart starts again from the oldest). Proposals that ended
 * without paying anything are deleted after the retention period whether or not anyone approved
 * them; proposals that paid anything are kept as the books' record. Read tokens whose issuer is no
 * longer a signer are revoked, and tokens that expired a week ago are deleted. Never overlaps itself.
 */
export function makeSweep(ctx: PoolContext): () => Promise<SweepResult> {
  let running = false;
  let resumeAfter: OpenCursor | undefined;
  let tokensAfter: ReadTokenCursor | undefined;
  let lastAlerts = "";
  return async () => {
    if (running) return { checked: 0, deleted: 0, released: 0, revokedTokens: 0, skipped: true };
    running = true;
    try {
      const deleted = await ctx.store.pruneEnded(ctx.now() - ctx.retention);
      const released = await ctx.store.releaseIdleBooks(ctx.now() - ctx.idleBookSeconds);
      await ctx.store.purgeReadTokens(ctx.now() - FIXED.readTokenKeepSeconds);
      await ctx.store.releaseIdle(ctx.now() - ctx.idleBookSeconds, ctx.now());
      for (const l of Object.values(ctx.limiters)) l.sweep();
      const started = Date.now();
      let checked = 0;
      let partial = false;
      scan: for (;;) {
        const page = await ctx.store.listOpen(FIXED.sweepPage, resumeAfter);
        if (page.length === 0) {
          resumeAfter = undefined;
          break;
        }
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
          resumeAfter = { updatedAt: s.updatedAt, id: s.proposal.id };
          if (Date.now() - started >= ctx.lim.sweepSeconds * 1000) {
            partial = true;
            break scan;
          }
        }
        if (page.length < FIXED.sweepPage) {
          resumeAfter = undefined;
          break;
        }
      }
      // The read tokens get a budget of their own, so a long pass over proposals never starves them.
      const tokens = await recheckIssuers(ctx, tokensAfter, ctx.lim.sweepSeconds * 1000);
      tokensAfter = tokens.next;
      const stats = await measure(ctx);
      ctx.stats = { at: ctx.now(), value: stats };
      const alerts = stats.alerts.join(" ");
      if (alerts !== lastAlerts) {
        lastAlerts = alerts;
        if (alerts !== "") console.error(`pool alert: ${alerts}`);
      }
      return {
        checked,
        deleted,
        released,
        revokedTokens: tokens.revoked,
        ...(partial ? { partial } : {}),
      };
    } finally {
      running = false;
    }
  };
}
