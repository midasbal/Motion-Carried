import { randomBytes } from "node:crypto";
import {
  READ_TOKEN_KINDS,
  READ_TOKEN_MAX_SECONDS,
  type ReadAccessAction,
  type ReadTokenInfo,
  type ReadTokenIssued,
  type ReadTokenKind,
  type ReadTokenList,
  readAccessMessage,
  readTokenTarget,
  toHex,
} from "@motion-carried/core";
import { treasuryOf } from "../address.js";
import { forgetPrivate, hashOfSecret, isPrivate, readAccess } from "../auth.js";
import { limited, type PoolContext } from "../context.js";
import { fail, type Json, readBody, reply } from "../respond.js";
import { ReadCapReached, type ReadTokenRow } from "../store.js";
import { proofKey, proofTime, requireSigner, spendProof } from "./signer-proof.js";

const MAX_DAYS = READ_TOKEN_MAX_SECONDS / 86400;

export const tokenInfo = (t: ReadTokenRow): ReadTokenInfo => ({
  id: t.id,
  kind: t.kind,
  issuer: t.issuer,
  issuedAt: t.issuedAt,
  expiresAt: t.expiresAt,
  ...(t.revokedAt === undefined ? {} : { revokedAt: t.revokedAt }),
});

interface Change {
  readonly address: string;
  readonly signer: string;
  /** Records the proof as used; called right before the change it authorizes. */
  spend(): Promise<void>;
}

/** A signed change of private reads: the proof must be a current signer's, made just now. Nothing is spent yet. */
async function signedBy(
  ctx: PoolContext,
  address: string,
  action: ReadAccessAction,
  target: string,
  raw: Json,
): Promise<Change> {
  const t = treasuryOf(address);
  const network = ctx.chain.network.name;
  const at = proofTime(raw.at, ctx);
  const signer = await requireSigner(
    ctx,
    t,
    readAccessMessage(action, { network, treasury: t.address, target, at }),
    raw.proof,
  );
  return {
    address: t.address,
    signer,
    spend: async () => {
      limited(
        ctx.limiters.webhookChanges.hit(`private|${t.address}`),
        "read access changes for this treasury",
      );
      await spendProof(
        ctx,
        proofKey("private", action, network, t.address, target, at, signer),
        at,
      );
    },
  };
}

const needsPrivateOn = (): never =>
  fail("wrong_state", "Turn private reads on for this treasury first.");

/** POST and DELETE /v1/treasuries/{address}/private: a current signer turns private reads on, or off (which revokes every token). */
export async function setPrivate(
  ctx: PoolContext,
  req: Request,
  address: string,
  on: boolean,
): Promise<Response> {
  const raw = await readBody(req);
  const change = await signedBy(ctx, address, on ? "on" : "off", "none", raw);
  await change.spend();
  const network = ctx.chain.network.name;
  try {
    if (on) {
      await ctx.store.enablePrivate(
        network,
        change.address,
        change.signer,
        ctx.now(),
        ctx.lim.privateTreasuries,
      );
    } else {
      await ctx.store.disablePrivate(network, change.address, ctx.now(), change.signer);
    }
  } catch (e) {
    if (e instanceof ReadCapReached) {
      return fail(
        "too_large",
        `This pool keeps private reads for at most ${e.limit} treasuries and is full. Run your own pool, or ask the operator.`,
      );
    }
    throw e;
  } finally {
    forgetPrivate(ctx, change.address);
  }
  return reply(200, { private: on });
}

/** POST /v1/treasuries/{address}/read-tokens: issue a token. The answer is the only time it is shown. */
export async function issue(ctx: PoolContext, req: Request, address: string): Promise<Response> {
  const raw = await readBody(req);
  const kind = raw.kind;
  if (!READ_TOKEN_KINDS.includes(kind as ReadTokenKind)) {
    return fail("bad_request", `kind is one of ${READ_TOKEN_KINDS.join(", ")}.`);
  }
  const life = raw.lifetimeSeconds;
  if (typeof life !== "number" || !Number.isInteger(life) || life < 1) {
    return fail("bad_request", "lifetimeSeconds is a whole number of seconds, at least 1.");
  }
  if (life > READ_TOKEN_MAX_SECONDS) {
    return fail("bad_request", `A read token lives at most ${MAX_DAYS} days. Ask for less.`);
  }
  const change = await signedBy(ctx, address, "issue", readTokenTarget(kind as string, life), raw);
  if (!(await isPrivate(ctx, change.address))) return needsPrivateOn();
  await change.spend();
  const id = toHex(randomBytes(8));
  const secret = toHex(randomBytes(32));
  const now = ctx.now();
  const row: ReadTokenRow = {
    id,
    network: ctx.chain.network.name,
    treasury: change.address,
    kind: kind as ReadTokenKind,
    hash: hashOfSecret(secret),
    issuer: change.signer,
    issuedAt: now,
    expiresAt: now + life,
  };
  try {
    await ctx.store.addReadToken(row, ctx.lim.readTokensPerTreasury);
  } catch (e) {
    if (e instanceof ReadCapReached) {
      return fail(
        "wrong_state",
        `This treasury already has ${e.limit} active read tokens. Revoke one first.`,
      );
    }
    throw e;
  }
  const out: ReadTokenIssued = {
    token: `${kind === "bearer" ? "mcr" : "mcf"}_${id}_${secret}`,
    info: tokenInfo(row),
  };
  return reply(201, out);
}

/** GET /v1/treasuries/{address}/read-tokens. Needs a token of this treasury; without one the list is empty, like any treasury's with no tokens. */
export async function listTokens(
  ctx: PoolContext,
  req: Request,
  address: string,
): Promise<Response> {
  const t = treasuryOf(address);
  const visible = (await isPrivate(ctx, t.address)) && (await readAccess(ctx, req).may(t.address));
  const rows = visible ? await ctx.store.readTokensOf(ctx.chain.network.name, t.address) : [];
  const out: ReadTokenList = { items: rows.map(tokenInfo) };
  return reply(200, out);
}

/** DELETE /v1/treasuries/{address}/read-tokens/{id}. */
export async function revoke(
  ctx: PoolContext,
  req: Request,
  address: string,
  id: string,
): Promise<Response> {
  const raw = await readBody(req);
  const change = await signedBy(ctx, address, "revoke", id, raw);
  if (!(await isPrivate(ctx, change.address))) return needsPrivateOn();
  const row = await ctx.store.getReadToken(id);
  if (!row || row.treasury !== change.address || row.network !== ctx.chain.network.name) {
    return fail("not_found", "This treasury has no read token with this id.");
  }
  await change.spend();
  await ctx.store.revokeReadToken(id, ctx.now(), change.signer);
  return reply(200, { revoked: id });
}
