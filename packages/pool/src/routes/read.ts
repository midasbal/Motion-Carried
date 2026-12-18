import {
  canonicalJson,
  OPEN_STATUSES,
  POOL_LIMITS,
  type PoolHealth,
  type PoolList,
  type PoolListItem,
  PROPOSAL_ID_PATTERN,
  PROPOSAL_STATUSES,
  type ProposalStatus,
  sha256,
  TX_HASH_PATTERN,
  toHex,
  utf8,
} from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import { type PoolContext, viewOf } from "../context.js";
import { refresh } from "../refresh.js";
import { etagMatches, etagOf, fail, notModified, reply } from "../respond.js";
import type { ListCursor, StoredProposal } from "../store.js";

export const toItem = (s: StoredProposal): PoolListItem => ({
  id: s.proposal.id,
  kind: s.proposal.kind,
  status: s.proposal.status,
  treasury: s.proposal.treasury,
  network: s.proposal.network,
  creator: s.proposal.creator,
  createdAt: s.proposal.createdAt,
  expiry: s.proposal.expiry,
  ...(s.proposal.label === undefined ? {} : { label: s.proposal.label }),
  chunks: s.proposal.chunks.length,
  executed: s.proposal.chunks.filter((c) => c.state === "executed").length,
  approvers: new Set(s.proposal.approvals.map((a) => a.signer)).size,
  version: s.version,
  number: s.number,
});

export async function health(ctx: PoolContext, req: Request, client: string): Promise<Response> {
  const stats = await ctx.store.stats();
  // The chain is asked at most every 10 seconds, however often health is: it is a free route.
  let ledger: number | undefined;
  const cached = ctx.healthLedger;
  if (cached && ctx.now() - cached.at < 10) ledger = cached.ledger;
  else {
    try {
      ledger = await ctx.chain.ledger();
      ctx.healthLedger = { ledger, at: ctx.now() };
    } catch {
      ledger = undefined;
    }
  }
  const out: PoolHealth = {
    ok: true,
    network: ctx.chain.network.name,
    store: ctx.store.kind,
    ...(ledger === undefined ? {} : { ledger }),
    proposals: stats.proposals,
    open: stats.open,
    serverTime: ctx.now(),
    client,
    ...(ctx.debugHeaders
      ? {
          forwarded: {
            "x-forwarded-for": req.headers.get("x-forwarded-for") ?? "",
            "x-real-ip": req.headers.get("x-real-ip") ?? "",
          },
        }
      : {}),
  };
  return reply(200, out);
}

export async function getOne(ctx: PoolContext, req: Request, id: string): Promise<Response> {
  let s = await ctx.store.get(id);
  if (!s) return fail("not_found", "No proposal has this id.");
  s = await refresh(ctx, s);
  const etag = etagOf(s.version);
  if (etagMatches(req, etag)) return notModified(etag);
  return reply(200, viewOf(ctx, s), { etag });
}

export async function list(ctx: PoolContext, req: Request, url: URL): Promise<Response> {
  const treasury = url.searchParams.get("treasury") ?? "";
  if (!StrKey.isValidContract(treasury) && !StrKey.isValidEd25519PublicKey(treasury)) {
    return fail("bad_request", "Give the treasury address to list, as ?treasury=C... or G....");
  }
  const rawStatus = url.searchParams.get("status");
  let statuses: ProposalStatus[] | undefined;
  if (rawStatus === "open") statuses = [...OPEN_STATUSES];
  else if (rawStatus) {
    statuses = rawStatus.split(",").map((x) => x.trim()) as ProposalStatus[];
    if (statuses.some((x) => !PROPOSAL_STATUSES.includes(x))) {
      return fail("bad_request", `Unknown status. Use ${PROPOSAL_STATUSES.join(", ")} or open.`);
    }
  }
  const limitRaw = url.searchParams.get("limit");
  const limit = limitRaw === null ? POOL_LIMITS.listDefault : Number(limitRaw);
  if (!Number.isInteger(limit) || limit < 1 || limit > POOL_LIMITS.listMax) {
    return fail("bad_request", `The limit is a whole number from 1 to ${POOL_LIMITS.listMax}.`);
  }
  let cursor: ListCursor | undefined;
  const rawCursor = url.searchParams.get("cursor");
  if (rawCursor) {
    try {
      const [at, id] = atob(rawCursor.replace(/-/g, "+").replace(/_/g, "/")).split(":");
      if (!Number.isSafeInteger(Number(at)) || !id || !PROPOSAL_ID_PATTERN.test(id))
        throw new Error("bad");
      cursor = { createdAt: Number(at), id };
    } catch {
      return fail("bad_request", "The cursor is not one this pool gave out.");
    }
  }
  const page = await ctx.store.list({
    network: ctx.chain.network.name,
    treasury,
    limit,
    ...(statuses ? { statuses } : {}),
    ...(cursor ? { cursor } : {}),
  });
  const out: PoolList = {
    items: page.items.map(toItem),
    ...(page.next
      ? {
          next: btoa(`${page.next.createdAt}:${page.next.id}`)
            .replace(/\+/g, "-")
            .replace(/\//g, "_")
            .replace(/=+$/, ""),
        }
      : {}),
  };
  const etag = `"${toHex(sha256(utf8(canonicalJson(out)))).slice(0, 16)}"`;
  if (etagMatches(req, etag)) return notModified(etag);
  return reply(200, out, { etag });
}

/** The proposals that have a chunk behind a transaction hash, as summaries. */
export async function byTransaction(ctx: PoolContext, hash: string): Promise<Response> {
  if (!TX_HASH_PATTERN.test(hash))
    return fail("bad_request", "A transaction hash is 64 lowercase hexadecimal characters.");
  const found = await ctx.store.findByTx(ctx.chain.network.name, hash, 10);
  const out: PoolList = { items: found.map(toItem) };
  return reply(200, out);
}
