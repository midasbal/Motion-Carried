import { createHash, timingSafeEqual } from "node:crypto";
import {
  isTreasurySignerId,
  READ_TOKEN_PATTERN,
  READ_TOKENS_PER_REQUEST,
  type ReadTokenKind,
  type TreasuryState,
} from "@motion-carried/core";
import { treasuryOf } from "./address.js";
import type { PoolContext } from "./context.js";
import { FIXED } from "./limits.js";
import type { ReadTokenCursor, ReadTokenRow } from "./store.js";

/**
 * Who may read a private treasury. A treasury that turned private reads on is read only with a
 * read token a current signer issued; every other treasury is read as before. Every read route asks
 * `readAccess(...).may(treasury)` and answers with what it would give for a treasury it knows
 * nothing about when the answer is no, so a refusal never says that the address is private.
 * A token the pool does not accept is treated exactly as no token: nothing is refused for it alone.
 */

export interface ReadAccess {
  /** True when the treasury is not private, or a token this request carries is valid for it. */
  may(treasury: string): Promise<boolean>;
}

interface Presented {
  readonly token: string;
  /** What the place it came from accepts: a bearer token in the header, a feed token in the URL. */
  readonly kind: ReadTokenKind;
}

const kindOfToken = (token: string): ReadTokenKind =>
  token.startsWith("mcr_") ? "bearer" : "feed";

/** A token's secret as it is stored: the hex of its SHA-256. */
export const hashOfSecret = (secret: string): string =>
  createHash("sha256").update(secret).digest("hex");

/**
 * The tokens a request carries: up to READ_TOKENS_PER_REQUEST comma separated bearer tokens in the
 * Authorization header and, for the Atom feed only, one feed token in the `token` query value.
 */
export function presentedTokens(req: Request, feed: boolean): Presented[] {
  const out: Presented[] = [];
  const bearer = /^bearer\s+(.+)$/i.exec(req.headers.get("authorization") ?? "");
  for (const raw of (bearer?.[1] ?? "").split(",").slice(0, READ_TOKENS_PER_REQUEST)) {
    const token = raw.trim();
    if (READ_TOKEN_PATTERN.test(token)) out.push({ token, kind: "bearer" });
  }
  const query = feed ? new URL(req.url).searchParams.get("token") : null;
  if (query !== null && READ_TOKEN_PATTERN.test(query)) out.push({ token: query, kind: "feed" });
  return out;
}

const networkOf = (ctx: PoolContext): string => ctx.chain.network.name;

/** Whether the treasury has private reads on. Kept for a few seconds; a change in this process clears it. */
export async function isPrivate(ctx: PoolContext, treasury: string): Promise<boolean> {
  const key = `${networkOf(ctx)}:${treasury}`;
  const known = ctx.privacy.get(key);
  if (known !== undefined) return known;
  const on = await ctx.store.isPrivate(ctx.chain.network.name, treasury);
  ctx.privacy.set(key, on);
  return on;
}

export function forgetPrivate(ctx: PoolContext, treasury: string): void {
  ctx.privacy.delete(`${networkOf(ctx)}:${treasury}`);
}

export type IssuerCheck = "ok" | "revoked" | "unreadable";

/**
 * Whether a reading that does not show the issuer is good enough to end a token for good. Ending a
 * token cannot be undone, and a lagging node or a read taken while a change is half applied shows
 * an issuer as absent who is not. A smart treasury's reading carries the close time of the ledger it
 * was taken at: it ends the token only when that ledger closed at or after the time the grant was
 * made, so it is at least as recent as the state the grant was checked against; an older reading,
 * or one that does not say when its ledger closed, is treated as a failed read. A classic
 * treasury's reading carries no ledger time, so it ends the token only when an earlier reading, at
 * least `readTokenRecheckSeconds` before, also found the issuer absent.
 */
function absenceIsCertain(
  ctx: PoolContext,
  token: ReadTokenRow,
  state: TreasuryState,
  at: number,
): boolean {
  if ("ledger" in state) {
    return state.closeTime !== undefined && state.closeTime >= token.issuedAt;
  }
  const first = ctx.issuerAbsent.get(token.id);
  if (first === undefined) {
    ctx.issuerAbsent.set(token.id, at);
    return false;
  }
  return at - first >= FIXED.readTokenRecheckSeconds;
}

/**
 * Whether the signer who issued a token is still a signer of its treasury, and, for a wallet
 * signer, whether its key can still sign for its own account. A good answer is reused
 * for `readTokenRecheckSeconds`. When the chain cannot be read, or the reading is not certain to be
 * as recent as the grant (see `absenceIsCertain`), the last good answer is trusted for
 * `readTokenGraceSeconds` since it was made, then the token is refused for that request; it is kept
 * and looked at again later. Only a certain absence of the issuer revokes the token. `fresh` skips
 * the reuse (the sweep); `readState` lets the sweep share one chain read among a treasury's tokens.
 */
export async function checkIssuer(
  ctx: PoolContext,
  token: ReadTokenRow,
  options: { fresh?: boolean; readState?: () => Promise<TreasuryState> } = {},
): Promise<IssuerCheck> {
  const lastGood = ctx.issuerChecks.get(token.id);
  const at = ctx.now();
  if (!options.fresh && lastGood !== undefined && at - lastGood < FIXED.readTokenRecheckSeconds) {
    return "ok";
  }
  let state: TreasuryState;
  try {
    state = await (
      options.readState ?? (() => ctx.chain.state(treasuryOf(token.treasury).kind, token.treasury))
    )();
  } catch {
    return lastGood === undefined ? "unreadable" : "ok";
  }
  let signs = isTreasurySignerId(state, token.issuer);
  if (signs && token.issuer.startsWith("delegated:")) {
    // A wallet signer is its own account's key: it counts only while that key can still sign now,
    // the same rule a signer's proof meets (see delegateStillSigns).
    try {
      signs = await ctx.chain.masterKeyCanSign(token.issuer.slice("delegated:".length));
    } catch {
      return lastGood === undefined ? "unreadable" : "ok";
    }
  }
  if (signs) {
    ctx.issuerChecks.set(token.id, at);
    ctx.issuerAbsent.delete(token.id);
    return "ok";
  }
  if (!absenceIsCertain(ctx, token, state, at)) return lastGood === undefined ? "unreadable" : "ok";
  await ctx.store.revokeReadToken(token.id, at);
  ctx.issuerChecks.delete(token.id);
  ctx.issuerAbsent.delete(token.id);
  return "revoked";
}

function sameHash(stored: string, secret: string): boolean {
  const a = Buffer.from(stored, "hex");
  const b = Buffer.from(hashOfSecret(secret), "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

async function accepted(ctx: PoolContext, p: Presented, treasury: string): Promise<boolean> {
  const [, id = "", secret = ""] = p.token.split("_");
  if (kindOfToken(p.token) !== p.kind) return false;
  const row = await ctx.store.getReadToken(id);
  if (!row || !sameHash(row.hash, secret)) return false;
  if (
    row.network !== networkOf(ctx) ||
    row.treasury !== treasury ||
    row.kind !== p.kind ||
    row.revokedAt !== undefined ||
    row.expiresAt <= ctx.now()
  ) {
    return false;
  }
  return (await checkIssuer(ctx, row)) === "ok";
}

/** The access a request has. Pass `feed` for the Atom feed route, which also takes a feed token from the URL. */
export function readAccess(ctx: PoolContext, req: Request, feed = false): ReadAccess {
  const answers = new Map<string, Promise<boolean>>();
  const decide = async (treasury: string): Promise<boolean> => {
    if (!(await isPrivate(ctx, treasury))) return true;
    for (const p of presentedTokens(req, feed)) if (await accepted(ctx, p, treasury)) return true;
    return false;
  };
  return {
    may(treasury) {
      let answer = answers.get(treasury);
      if (!answer) {
        answer = decide(treasury);
        answers.set(treasury, answer);
      }
      return answer;
    },
  };
}

/**
 * Check the issuers of the active tokens against the chain, starting after `after`, until the
 * budget (in milliseconds) is spent. Revokes the tokens whose issuer is gone. Returns how many it
 * revoked and where to resume (undefined when it reached the end).
 */
export async function recheckIssuers(
  ctx: PoolContext,
  after: ReadTokenCursor | undefined,
  budgetMs: number,
): Promise<{ revoked: number; next: ReadTokenCursor | undefined }> {
  const stopAt = Date.now() + budgetMs;
  let revoked = 0;
  let shared: { key: string; state: Promise<TreasuryState> } | undefined;
  for (;;) {
    const page = await ctx.store.activeReadTokens(ctx.now(), FIXED.readTokenPage, after);
    for (const row of page) {
      after = { network: row.network, treasury: row.treasury, id: row.id };
      if (row.network === networkOf(ctx)) {
        const key = `${row.network}:${row.treasury}`;
        if (shared?.key !== key) {
          shared = { key, state: ctx.chain.state(treasuryOf(row.treasury).kind, row.treasury) };
        }
        const state = shared.state;
        const verdict = await checkIssuer(ctx, row, { fresh: true, readState: () => state });
        if (verdict === "revoked") revoked += 1;
      }
      if (Date.now() >= stopAt) return { revoked, next: after };
    }
    if (page.length < FIXED.readTokenPage) return { revoked, next: undefined };
  }
}
