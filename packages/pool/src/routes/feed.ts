import { StrKey } from "@stellar/stellar-sdk";
import { atomFeed } from "../atom.js";
import type { PoolContext } from "../context.js";
import { BASE_HEADERS, etagMatches, fail, notModified } from "../respond.js";

export const FEED_ENTRIES = 50;

/** The treasury's recent events as an Atom feed. Events never change, so the newest one names the version. */
export async function feed(ctx: PoolContext, req: Request, address: string): Promise<Response> {
  if (!StrKey.isValidContract(address) && !StrKey.isValidEd25519PublicKey(address)) {
    return fail("bad_request", "Give the treasury address, as C... or G....");
  }
  const network = ctx.chain.network.name;
  const events = await ctx.store.listEvents({ network, treasury: address, limit: FEED_ENTRIES });
  const etag = `"feed-${events[0]?.seq ?? 0}"`;
  if (etagMatches(req, etag)) return notModified(etag);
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
