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
  purposeOf,
  sha256,
  TX_HASH_PATTERN,
  toHex,
  utf8,
} from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import { readAccess } from "../auth.js";
import { chainReadAllowed, limited, type PoolContext, refreshCost, viewOf } from "../context.js";
import { needsRefresh, refresh } from "../refresh.js";
import { etagMatches, etagOf, fail, notModified, reply } from "../respond.js";
import { poolStats } from "../stats.js";
import type { ListCursor, ListPage, StoredProposal } from "../store.js";

/** A proposal as a list shows it: public by treasury address, so no label, only what a person needs to find the right one. */
export const toItem = (s: StoredProposal): PoolListItem => ({
  id: s.proposal.id,
  kind: s.proposal.kind,
  status: s.proposal.status,
  treasury: s.proposal.treasury,
  network: s.proposal.network,
  creator: s.proposal.creator,
  createdAt: s.proposal.createdAt,
  expiry: s.proposal.expiry,
  purpose: purposeOf(s.proposal),
  chunks: s.proposal.chunks.length,
  executed: s.proposal.chunks.filter((c) => c.state === "executed").length,
  approvers: new Set(s.proposal.approvals.map((a) => a.signer)).size,
  version: s.version,
  number: s.number,
});

export async function health(ctx: PoolContext, req: Request, client: string): Promise<Response> {
  const stats = await poolStats(ctx);
  // The chain is asked at most every 10 seconds, however often health is: it is a free route. A read
  // that failed is kept for those 10 seconds too, and requests that arrive while one read is under
  // way wait for it, so a node that is down is not asked again by every request.
  const cached = ctx.healthLedger;
  let ledger: number | undefined;
  if (cached && ctx.now() - cached.at < 10) ledger = cached.ledger;
  else {
    ctx.healthRead ??= ctx.chain.ledger().then(
      (l) => {
        ctx.healthLedger = { ledger: l, at: ctx.now() };
        return l;
      },
      () => {
        ctx.healthLedger = { ledger: undefined, at: ctx.now() };
        return undefined;
      },
    );
    try {
      ledger = await ctx.healthRead;
    } finally {
      ctx.healthRead = undefined;
    }
  }
  const out: PoolHealth = {
    ok: true,
    network: ctx.chain.network.name,
    store: ctx.store.kind,
    ...(ctx.build === undefined ? {} : { build: ctx.build }),
    ...(ledger === undefined ? {} : { ledger }),
    proposals: stats.proposals,
    open: stats.open,
    proposalCeiling: ctx.lim.maxProposals,
    ...(stats.books === undefined
      ? {}
      : { books: { live: stats.books, ceiling: ctx.lim.maxTreasuries } }),
    retention: { proposalSeconds: ctx.retention, idleBookSeconds: ctx.idleBookSeconds },
    ...(stats.databaseBytes === undefined ? {} : { databaseBytes: stats.databaseBytes }),
    alerts: stats.alerts,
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

/**
 * The pool's look at the chain for one open proposal, waited for at most `refreshWaitSeconds`. A
 * node that is behind can take far longer than a page is willing to wait, so past the deadline the
 * stored copy is answered (the same document, a little older) and the look carries on by itself:
 * what it writes lands after the answer, and a failure of it is logged once, never raised.
 */
async function refreshWithin(ctx: PoolContext, s: StoredProposal): Promise<StoredProposal> {
  const look = refresh(ctx, s);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), ctx.lim.refreshWaitSeconds * 1000);
  });
  try {
    const first = await Promise.race([look, late]);
    if (first !== "late") return first;
    look.catch((e: unknown) =>
      console.error(
        "pool: a late look at the chain failed:",
        e instanceof Error ? e.message : String(e),
      ),
    );
    return s;
  } finally {
    clearTimeout(timer);
  }
}

export async function getOne(
  ctx: PoolContext,
  req: Request,
  ip: string,
  id: string,
): Promise<Response> {
  let s = await ctx.store.get(id);
  // A proposal of a private treasury is refused before anything else is done with it, in the words for an id nobody has.
  if (!s || !(await readAccess(ctx, req).may(s.proposal.treasury))) {
    return fail("not_found", "No proposal has this id.");
  }
  // Looking the proposal up on the chain costs the pool a read, so a visitor who has used their
  // share is given the stored answer instead of an error: it is the same proposal, a little older.
  if (needsRefresh(ctx, s) && chainReadAllowed(ctx, ip, refreshCost(s.proposal)))
    s = await refreshWithin(ctx, s);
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
  const page: ListPage = (await readAccess(ctx, req).may(treasury))
    ? await ctx.store.list({
        network: ctx.chain.network.name,
        treasury,
        limit,
        ...(statuses ? { statuses } : {}),
        ...(cursor ? { cursor } : {}),
      })
    : { items: [] };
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
export async function byTransaction(
  ctx: PoolContext,
  req: Request,
  ip: string,
  hash: string,
): Promise<Response> {
  if (!TX_HASH_PATTERN.test(hash))
    return fail("bad_request", "A transaction hash is 64 lowercase hexadecimal characters.");
  limited(ctx.limiters.expensiveReads.hit(ip), "transaction lookups from this address");
  const found = await ctx.store.findByTx(ctx.chain.network.name, hash, 10);
  // Proposals of private treasuries are left out unless a token this request carries opens that treasury.
  const access = readAccess(ctx, req);
  const shown: StoredProposal[] = [];
  for (const s of found) if (await access.may(s.proposal.treasury)) shown.push(s);
  const out: PoolList = { items: shown.map(toItem) };
  return reply(200, out);
}
