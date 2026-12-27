import {
  type ChunkRecord,
  type ExecutionResult,
  isSmartChunk,
  settleChunk,
  TX_HASH_PATTERN,
} from "@motion-carried/core";
import { readAccess } from "../auth.js";
import { chainCall, limited, mutate, type PoolContext, treasuryKnown, viewOf } from "../context.js";
import { etagOf, fail, readBody, reply } from "../respond.js";

/**
 * Why a transaction is not shown yet. A smart chunk's authorization expires at a ledger, so it can
 * only have been used before that; when even that ledger is older than what the network's RPC keeps,
 * the transaction will never be shown and asking again is no use. The pool says so instead.
 */
function pendingReason(chunk: ChunkRecord, oldestLedger: number | undefined): string {
  const outsideWindow =
    isSmartChunk(chunk.signable) &&
    oldestLedger !== undefined &&
    chunk.signable.expiryLedger < oldestLedger;
  return outsideWindow
    ? "This transaction is older than what the network's RPC keeps, so the pool cannot confirm it. Nothing was recorded."
    : "The network does not show this transaction yet. Nothing was recorded; ask again in a few seconds.";
}

/**
 * POST /v1/proposals/{id}/executions: a hint, never a claim. The pool reads the transaction from
 * the chain itself. Only a successful transaction that carries this chunk's authorization (smart)
 * or is this chunk's transaction (classic) is recorded. A transaction not seen yet changes nothing
 * and can be asked about again; a failed one changes nothing and is never stored as final; one that
 * is not this chunk's is refused. The pool cannot be led into recording a payment that did not happen.
 */
export async function executions(ctx: PoolContext, req: Request, ip: string, id: string) {
  const raw = await readBody(req);
  const index = raw.chunk;
  const hash = raw.txHash;
  if (!Number.isInteger(index) || typeof hash !== "string" || !TX_HASH_PATTERN.test(hash)) {
    return fail(
      "bad_request",
      "Give the chunk number (counting from 0) and the 64 character transaction hash.",
    );
  }
  const idx = index as number;
  const first = await ctx.store.get(id);
  // A proposal of a private treasury is answered as an id nobody has until a read token is shown.
  if (!first || !(await readAccess(ctx, req).may(first.proposal.treasury))) {
    return fail("not_found", "No proposal has this id.");
  }
  const chunk0 = first.proposal.chunks[idx];
  if (!chunk0) return fail("bad_request", `This proposal has no chunk ${idx}.`);
  if (chunk0.state === "executed") {
    if (chunk0.txHash === hash) {
      const out: ExecutionResult = { settled: true, state: "executed", view: viewOf(ctx, first) };
      return reply(200, out, { etag: etagOf(first.version) });
    }
    return fail(
      "wrong_state",
      "A different transaction is already recorded as having paid this chunk.",
    );
  }
  // Each hint costs the pool a read of the chain, so it has a budget per address, and one per
  // proposal and address that is charged only for a hash this pool has not been asked about yet.
  // The proposal's budget is never shared between addresses and never spent on a hash already
  // recorded, so a stranger cannot use it up for the people who really ran the chunk.
  limited(ctx.limiters.hintsByIp.hit(ip), "transaction hints from this address");
  const asked = `${id}:${idx}:${hash}`;
  if (!ctx.hinted.fresh(asked)) {
    limited(
      ctx.limiters.hintsByProposal.hit(`${id}:${ip}`),
      "new transaction hints for this proposal from this address",
    );
    // Every new hint costs the pool's public node a read whoever sends it, so all addresses together
    // have one budget too, with a reserved lane for treasuries the pool keeps.
    limited(
      ctx.limiters.hintsGlobal.hit(
        await treasuryKnown(ctx, first.proposal.network, first.proposal.treasury),
      ),
      "new transaction hints from everyone",
    );
    ctx.hinted.set(asked, ctx.now());
  }
  const conf = await chainCall(() => ctx.chain.confirm(chunk0, hash));
  if (conf.state === "mismatch") {
    return fail(
      "invalid_execution",
      `That transaction is not an execution of this chunk, so nothing was recorded. ${conf.reason}.`,
    );
  }
  if (conf.state === "pending") {
    const out: ExecutionResult = {
      settled: false,
      state: "pending",
      reason: pendingReason(chunk0, conf.oldestLedger),
      view: viewOf(ctx, first),
    };
    return reply(202, out, { etag: etagOf(first.version) });
  }
  if (conf.state === "failed") {
    const out: ExecutionResult = {
      settled: false,
      state: "failed",
      reason: `${conf.reason}. Nothing was recorded; the chunk can still be run again.`,
      view: viewOf(ctx, first),
    };
    return reply(200, out, { etag: etagOf(first.version) });
  }
  const ledger = conf.ledger;
  const t = ctx.now();
  const saved = await mutate(ctx, id, async (s) => {
    const chunk = s.proposal.chunks[idx];
    if (!chunk) return fail("bad_request", `This proposal has no chunk ${idx}.`);
    if (chunk.state === "executed") {
      if (chunk.txHash === hash) return undefined;
      return fail(
        "wrong_state",
        "A different transaction is already recorded as having paid this chunk.",
      );
    }
    // The chain is the truth: this is recorded whatever the pool had shown, also for a proposal
    // that had expired or been cancelled in the meantime (cancelling never unsigned anything).
    return settleChunk(s.proposal, idx, { ok: true, txHash: hash, ledger }, t);
  });
  const out: ExecutionResult = { settled: true, state: "executed", view: viewOf(ctx, saved) };
  return reply(200, out, { etag: etagOf(saved.version) });
}
