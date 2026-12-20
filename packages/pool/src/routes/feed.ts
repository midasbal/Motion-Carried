import { EVENTS_PAGE_MAX, type PoolEvents } from "@motion-carried/core";
import { treasuryOf } from "../address.js";
import { atomFeed } from "../atom.js";
import { readAccess } from "../auth.js";
import type { PoolContext } from "../context.js";
import { BASE_HEADERS, etagMatches, fail, notModified, reply } from "../respond.js";

export const FEED_ENTRIES = 50;

/**
 * The treasury's recent events as an Atom feed. The ETag is the count and the highest sequence
 * number: with the highest alone, two commits that land out of order (the later one with the lower
 * number) would leave it unchanged and a reader would keep a stale feed.
 */
export async function feed(ctx: PoolContext, req: Request, address: string): Promise<Response> {
  treasuryOf(address);
  const network = ctx.chain.network.name;
  // Read the mark first: if an event lands before the list is read, the feed is newer than its tag, which only costs one extra fetch.
  const open = await readAccess(ctx, req, true).may(address);
  const mark = open ? await ctx.store.eventMark(network, address) : { count: 0, maxSeq: 0 };
  const etag = `"feed-${mark.count}-${mark.maxSeq}"`;
  if (etagMatches(req, etag)) return notModified(etag);
  const events = open
    ? await ctx.store.listEvents({ network, treasury: address, limit: FEED_ENTRIES })
    : [];
  const body = atomFeed(network, address, events, {
    linkTemplate: ctx.linkTemplate,
    ...(ctx.publicUrl ? { selfUrl: `${ctx.publicUrl}/v1/treasuries/${address}/feed.atom` } : {}),
  });
  return new Response(body, {
    status: 200,
    headers: {
      ...BASE_HEADERS,
      "content-type": "application/atom+xml; charset=utf-8",
      etag,
    },
  });
}

/**
 * GET /v1/treasuries/{address}/events?after=SEQ&limit=N. With `after`, every event after that
 * sequence number, oldest first, so a reader that keeps the last number it saw misses none.
 * Without it, the newest events, newest first. Numbers only, like the feed.
 */
export async function events(
  ctx: PoolContext,
  req: Request,
  address: string,
  url: URL,
): Promise<Response> {
  treasuryOf(address);
  const afterRaw = url.searchParams.get("after");
  const after = afterRaw === null ? undefined : Number(afterRaw);
  if (after !== undefined && (!Number.isSafeInteger(after) || after < 0)) {
    return fail(
      "bad_request",
      "after is a whole number from 0 up: the seq of the last event you saw.",
    );
  }
  const limitRaw = url.searchParams.get("limit");
  const limit = limitRaw === null ? FEED_ENTRIES : Number(limitRaw);
  if (!Number.isInteger(limit) || limit < 1 || limit > EVENTS_PAGE_MAX) {
    return fail("bad_request", `The limit is a whole number from 1 to ${EVENTS_PAGE_MAX}.`);
  }
  const items = (await readAccess(ctx, req).may(address))
    ? await ctx.store.listEvents({
        network: ctx.chain.network.name,
        treasury: address,
        limit,
        ...(after === undefined ? {} : { after }),
      })
    : [];
  const out: PoolEvents = { items };
  return reply(200, out);
}
