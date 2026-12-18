import {
  applyRevalidation,
  type ChunkRecord,
  isClassicChunk,
  isSmartChunk,
  markConsumed,
  OPEN_STATUSES,
  PoolError,
  type Proposal,
  revalidateProposal,
  settleChunk,
} from "@motion-carried/core";
import { chainCall, mutate, type PoolContext, sameProposal } from "./context.js";
import { type EventInfo, infoFor } from "./events.js";
import { StoreConflict, type StoredProposal } from "./store.js";

/** The one chunk of a classic proposal that can run next: sequence numbers fix the order. */
const firstOpenChunk = (p: Proposal): ChunkRecord | undefined =>
  p.chunks.find((c) => c.state !== "executed");

/**
 * Bring one open proposal in line with the chain, at most every few seconds unless forced.
 * Order matters: read the treasury first, then look for what has already happened on chain
 * (a classic chunk's transaction, a smart chunk's used authorization), and only then revalidate.
 * Revalidating first could judge a classic proposal invalid because its sequence number moved
 * when the payment itself was what moved it.
 *
 * Only a network that cannot be read is tolerated (the stored answer is served and nothing
 * changes). Any other failure is a fault in the pool and surfaces.
 */
export async function refresh(
  ctx: PoolContext,
  s0: StoredProposal,
  force = false,
): Promise<StoredProposal> {
  const p0 = s0.proposal;
  if (!OPEN_STATUSES.includes(p0.status)) return s0;
  const t = ctx.now();
  if (!force && t - (ctx.refreshed.get(p0.id) ?? 0) < ctx.lim.refreshSeconds) return s0;
  ctx.refreshed.set(p0.id, t);
  if (ctx.refreshed.size > 5000)
    for (const [k, v] of ctx.refreshed) if (t - v > 3600) ctx.refreshed.delete(k);
  let info: EventInfo = {};
  try {
    return await mutate(
      ctx,
      p0.id,
      async (s) => {
        let p = s.proposal;
        const state = await chainCall(() => ctx.chain.state(p.kind, p.treasury));
        p = await discover(ctx, p, t);
        p = applyRevalidation(p, revalidateProposal(p, state), t);
        info = infoFor(p, state);
        return sameProposal(p, s.proposal) ? undefined : p;
      },
      () => info,
    );
  } catch (e) {
    if (e instanceof PoolError && e.code === "chain_unavailable") return s0;
    if (e instanceof StoreConflict) return s0;
    if (e instanceof PoolError && e.code === "wrong_state") return s0;
    throw e;
  }
}

/** Find out from the chain what has happened to chunks nobody told the pool about. */
async function discover(ctx: PoolContext, p0: Proposal, t: number): Promise<Proposal> {
  let p = p0;
  const next = firstOpenChunk(p);
  if (!next) return p;
  if (isClassicChunk(next.signable)) {
    // A classic chunk is one transaction whose hash is fixed, so look it up.
    if (p.approvals.length === 0) return p;
    const conf = await chainCall(() =>
      ctx.chain.confirm(next, (next.signable as { txHash: string }).txHash),
    );
    if (conf.state === "executed") {
      p = settleChunk(
        p,
        next.index,
        { ok: true, txHash: (next.signable as { txHash: string }).txHash, ledger: conf.ledger },
        t,
      );
    }
    return p;
  }
  // A smart chunk's transaction is not known in advance, but using its authorization leaves a
  // mark on chain. A used authorization with no verified transaction is "consumed": it is not
  // shown as paid, and a verified hash (a hint, or a lookup) turns it into executed.
  if (p.approvals.length === 0) return p;
  for (const c of p.chunks) {
    if (!isSmartChunk(c.signable)) continue;
    if (c.state === "pending" && (await chainCall(() => ctx.chain.nonceUsed(c)))) {
      p = markConsumed(p, c.index, t);
    }
    if (p.chunks[c.index]?.state === "consumed") p = await locate(ctx, p, c.index, t);
  }
  return p;
}

/** How often the pool searches the chain for a consumed chunk's transaction, per chunk, in seconds. */
const LOCATE_EVERY = 60;

/**
 * A consumed chunk has no hash until someone says one. The pool looks for it itself, so a
 * stranger who keeps the hint budget spent cannot keep a paid chunk from being recorded. Only
 * what the chain confirms is recorded; whatever fails here (the transaction is older than the
 * RPC keeps, the network hiccups) leaves the chunk consumed, which a hint can still settle.
 */
async function locate(ctx: PoolContext, p: Proposal, index: number, t: number): Promise<Proposal> {
  const chunk = p.chunks[index];
  if (!chunk) return p;
  const key = `${p.id}:${index}`;
  if (t - (ctx.located.get(key) ?? 0) < LOCATE_EVERY) return p;
  ctx.located.set(key, t);
  if (ctx.located.size > 5000)
    for (const [k, v] of ctx.located) if (t - v > 3600) ctx.located.delete(k);
  try {
    const hash = await ctx.chain.findExecution(chunk);
    if (!hash) return p;
    const conf = await ctx.chain.confirm(chunk, hash);
    if (conf.state !== "executed") return p;
    return settleChunk(p, index, { ok: true, txHash: hash, ledger: conf.ledger }, t);
  } catch {
    return p;
  }
}
