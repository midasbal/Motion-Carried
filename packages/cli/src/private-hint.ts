import { type PoolClient, PoolError, type PoolProposal } from "@motion-carried/core";
import type { Ctx } from "./context.js";
import { poolKey, readTokensFor } from "./read-tokens.js";

/**
 * A pool answers a read of a treasury with private reads, without a token, exactly as it answers a
 * treasury it knows nothing about, so an empty or missing answer is all the CLI sees. When this
 * machine holds no token for the pool (and the treasury, when it is known), one line on the error
 * stream says what else the answer can mean and how to get a token. Never when a token is held.
 *
 * It is printed only where an empty answer is the whole point of the command or leaves a person
 * with no idea why: a read by proposal id (`fetchProposal`, used by every command that takes a
 * proposal id), `carried slots` and `carried watch`. A list that feeds another step (open proposals
 * for a check, the books, a payout) stays silent, so a public treasury with nothing open is not
 * second-guessed on every command.
 */
export function privateReadsHint(ctx: Ctx, treasury?: string): void {
  const scope = { pool: poolKey(ctx.poolUrl()), network: ctx.network.name };
  try {
    if (
      readTokensFor(ctx.stateDir, treasury ? { ...scope, treasury } : scope, ctx.now()).length > 0
    )
      return;
  } catch {
    // A file that cannot be read was already reported when the request was made.
  }
  ctx.io.err(
    `NOTE  An empty or missing answer can also mean the treasury has private reads and this machine holds no read token for it. A signer can issue one (carried treasury read-token issue ${treasury ?? "TREASURY"} --key NAME), and a colleague's token is kept with: carried treasury read-token save ${treasury ?? "TREASURY"}\n`,
  );
}

/** A proposal read by its id, with the same hint when the pool says it has no such proposal. */
export async function fetchProposal(
  ctx: Ctx,
  client: PoolClient,
  id: string,
): Promise<PoolProposal> {
  try {
    return await client.fetch(id);
  } catch (e) {
    if (e instanceof PoolError && e.code === "not_found") privateReadsHint(ctx);
    throw e;
  }
}
