import { existsSync, readFileSync, statSync } from "node:fs";
import { type PoolProposal, PROPOSAL_ID_PATTERN, parseBundle } from "@motion-carried/core";
import { UsageError } from "../args.js";
import type { Ctx } from "../context.js";
import { fetchProposal } from "../private-hint.js";

/** A proposal from a file (a bundle, no pool needed) or from a pool by id. Either way it is verified here. */
export async function loadProposal(
  ctx: Ctx,
  what: string | undefined,
): Promise<{ view: PoolProposal; source: string }> {
  if (!what) throw new UsageError("Give a proposal id (from a pool) or a proposal file.");
  if (existsSync(what) && statSync(what).isFile()) {
    return {
      view: await parseBundle(readFileSync(what, "utf8"), { passkey: ctx.passkey }),
      source: `file ${what}`,
    };
  }
  if (!PROPOSAL_ID_PATTERN.test(what)) {
    throw new UsageError(
      `"${what}" is neither a file that exists nor a proposal id (64 hex characters).`,
    );
  }
  if (ctx.offline) {
    throw new UsageError(
      "A proposal id is read from a pool, and --offline forbids the network: give a proposal file (carried export) instead.",
    );
  }
  const view = await fetchProposal(ctx, ctx.client(true), what);
  for (const u of view.unverified ?? []) ctx.io.err(`NOTE  chunk ${u.chunk + 1}: ${u.reason}\n`);
  const numbered =
    view.number === undefined
      ? ""
      : `, #${view.number} for this treasury in this pool (numbered by the pool, not signed, different in another pool)`;
  return { view, source: `pool ${ctx.poolUrl()}${numbered}` };
}
