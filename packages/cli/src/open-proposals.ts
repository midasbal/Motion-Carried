import type { Proposal } from "@motion-carried/core";
import type { Ctx } from "./context.js";
import { privateReadsHint } from "./private-hint.js";

/** The open proposals of a treasury as the impact preview needs them. */
export interface OpenProposals {
  readonly proposals: Proposal[];
  /** The treasury has more open proposals than are read (the first ones are). */
  readonly cut: boolean;
}

/** How many proposals are fetched at once: enough to be quick, few enough not to flood a pool. */
const AT_ONCE = 8;

/**
 * Every open proposal of the treasury through the pool's cursors, each one fetched and verified by
 * the client, a few at a time. Throws when the pool cannot be read: the caller decides whether that
 * stops the command or only says "not checked".
 */
export async function readOpenProposals(
  ctx: Ctx,
  treasury: string,
  kind?: Proposal["kind"],
): Promise<OpenProposals> {
  const client = ctx.client(false);
  const list = await client.listAll(treasury, { status: "open" });
  if (list.items.length === 0) privateReadsHint(ctx, treasury);
  const proposals: Proposal[] = [];
  for (let i = 0; i < list.items.length; i += AT_ONCE) {
    const fetched = await Promise.all(
      list.items.slice(i, i + AT_ONCE).map(async (item) => (await client.fetch(item.id)).proposal),
    );
    proposals.push(...fetched.filter((p) => kind === undefined || p.kind === kind));
  }
  return { proposals, cut: list.truncated };
}
