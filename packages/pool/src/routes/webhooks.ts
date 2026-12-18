import { createHash, randomBytes } from "node:crypto";
import {
  checkMessageProof,
  EVENT_TYPES,
  type EventType,
  isPasskeyProof,
  type PoolError,
  type ProposalKind,
  toHex,
  treasurySigner,
  WEBHOOK_FORMATS,
  type WebhookFormat,
  type WebhookInfo,
  type WebhookList,
  type WebhookRegistered,
  webhookMessage,
} from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import { chainCall, limited, type PoolContext } from "../context.js";
import { newFingerprintTag } from "../hostkey.js";
import { fail, isRecord, readBody, reply } from "../respond.js";
import {
  fingerprintOf,
  parseWebhookUrl,
  realIo,
  urlDigest,
  vetHost,
  WebhookRefused,
} from "../ssrf.js";
import { WebhookCapReached, type WebhookRow } from "../store.js";
import { actionProof } from "./actions.js";

/** Active hooks one receiver may have across all treasuries, so the pool cannot be aimed at one host from many treasuries. */
export const WEBHOOKS_PER_HOST = 5;

export const infoOf = (w: WebhookRow): WebhookInfo => ({
  id: w.id,
  fingerprint: w.fingerprint,
  format: w.format,
  events: w.events,
  includeLabels: w.labels,
  status: w.status,
  ...(w.reason === undefined ? {} : { reason: w.reason }),
  createdAt: w.createdAt,
  ...(w.lastAt === undefined
    ? {}
    : { last: { at: w.lastAt, ok: w.lastOk === true, result: w.lastResult ?? "" } }),
});

function treasuryOf(address: string): { kind: ProposalKind; address: string } {
  if (StrKey.isValidContract(address)) return { kind: "smart", address };
  if (StrKey.isValidEd25519PublicKey(address)) return { kind: "classic", address };
  return fail("bad_request", "Give the treasury address, as C... or G....");
}

function stamp(raw: unknown, ctx: PoolContext): number {
  const at = raw;
  if (typeof at !== "number" || !Number.isInteger(at)) {
    return fail("bad_request", "Give the time the proof was made, as whole unix seconds in `at`.");
  }
  if (Math.abs(ctx.now() - at) > ctx.lim.webhookProofSkewSeconds) {
    return fail(
      "proof_invalid",
      "The proof's time is too far from the pool's clock. Sign again with the current time.",
    );
  }
  return at;
}

/** Check the proof's mathematics, then that its signer belongs to the treasury now. */
async function requireSigner(
  ctx: PoolContext,
  action: "register" | "remove",
  t: { kind: ProposalKind; address: string },
  digest: string,
  at: number,
  rawProof: unknown,
): Promise<string> {
  const proof = actionProof(rawProof);
  if (isPasskeyProof(proof) && !ctx.chain.webauthnVerifiers.includes(proof.verifier)) {
    return fail("proof_invalid", "This passkey proof names a verifier this pool does not know.");
  }
  const message = webhookMessage(action, {
    network: ctx.chain.network.name,
    treasury: t.address,
    target: digest,
    at,
  });
  const check = await checkMessageProof(message, proof);
  if (!check.ok) return fail("proof_invalid", `The proof does not hold: ${check.reason}.`);
  const state = await chainCall(() => ctx.chain.state(t.kind, t.address));
  const signer = treasurySigner(state, proof, {
    ed25519: ctx.chain.ed25519Verifiers,
    webauthn: ctx.chain.webauthnVerifiers,
  });
  if (!signer) {
    return fail(
      "not_a_signer",
      "The proof is by a key that is not a current signer of this treasury.",
    );
  }
  return signer;
}

/**
 * A proof is good once: record it as used, or refuse it when it already was. Called right before
 * the change it authorizes, and only after a current signer's proof checked out, so a stranger
 * cannot fill the record and a refusal for another reason does not spend the proof.
 */
async function spendProof(
  ctx: PoolContext,
  action: "register" | "remove",
  t: { kind: ProposalKind; address: string },
  digest: string,
  at: number,
  signer: string,
): Promise<void> {
  const key = createHash("sha256")
    .update(`${action}|${ctx.chain.network.name}|${t.address}|${digest}|${at}|${signer}`)
    .digest("hex");
  const fresh = await ctx.store.useWebhookProof(
    key,
    ctx.now(),
    at + ctx.lim.webhookProofSkewSeconds + 1,
  );
  if (!fresh) {
    fail(
      "proof_invalid",
      "This proof was already used. Sign again with the current time; a proof works once.",
    );
  }
}

function eventsOf(raw: unknown): EventType[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > EVENT_TYPES.length) {
    return fail("bad_request", `events is a list of up to ${EVENT_TYPES.length} event types.`);
  }
  const out = new Set<EventType>();
  for (const e of raw) {
    if (typeof e !== "string" || !EVENT_TYPES.includes(e as EventType)) {
      return fail("bad_request", `Unknown event type. Use ${EVENT_TYPES.join(", ")}.`);
    }
    out.add(e as EventType);
  }
  return [...out];
}

export async function register(ctx: PoolContext, req: Request, address: string): Promise<Response> {
  const t = treasuryOf(address);
  const raw = await readBody(req);
  const rules = { allowLoopback: ctx.allowLoopbackWebhooks };
  if (typeof raw.url !== "string") return fail("bad_request", "Give the webhook URL as `url`.");
  const format = raw.format;
  if (typeof format !== "string" || !WEBHOOK_FORMATS.includes(format as WebhookFormat)) {
    return fail("bad_request", `format is one of ${WEBHOOK_FORMATS.join(", ")}.`);
  }
  if (raw.includeLabels !== undefined && typeof raw.includeLabels !== "boolean") {
    return fail("bad_request", "includeLabels is true or false.");
  }
  const events = eventsOf(raw.events);
  const at = stamp(raw.at, ctx);
  let url: URL;
  try {
    url = parseWebhookUrl(raw.url, rules);
  } catch (e) {
    if (e instanceof WebhookRefused) return fail("invalid_webhook", e.message);
    throw e;
  }
  const digest = urlDigest(url.toString());
  // Proof and membership first: a stranger costs the treasury none of its budget.
  const signer = await requireSigner(ctx, "register", t, digest, at, raw.proof);
  limited(ctx.limiters.webhookChanges.hit(t.address), "webhook changes for this treasury");
  try {
    await vetHost(url, ctx.webhookIo ?? realIo, rules);
  } catch (e) {
    if (e instanceof WebhookRefused) return fail("invalid_webhook", e.message);
    throw e;
  }
  await spendProof(ctx, "register", t, digest, at, signer);
  const network = ctx.chain.network.name;
  // A new secret every time a hook is registered, so registering again always yields a working one.
  const secret = format === "json" ? toHex(randomBytes(32)) : null;
  let row: WebhookRow;
  try {
    // The caps are counted by the store in the same transaction that writes the hook.
    row = await ctx.store.upsertWebhook(
      {
        id: toHex(randomBytes(16)),
        network,
        treasury: t.address,
        url: url.toString(),
        digest,
        fingerprint: fingerprintOf(url, newFingerprintTag()),
        format: format as WebhookFormat,
        events,
        labels: raw.includeLabels === true,
        secret,
      },
      ctx.now(),
      { perTreasury: ctx.lim.webhooksPerTreasury, perHost: WEBHOOKS_PER_HOST },
    );
  } catch (e) {
    if (e instanceof WebhookCapReached) {
      return fail(
        "wrong_state",
        e.scope === "treasury"
          ? `This treasury already has ${e.limit} webhooks. Remove one first.`
          : `This pool already sends to ${e.limit} webhooks at that host. Use another receiver, or ask whoever owns the other ones to remove one.`,
      );
    }
    throw e;
  }
  const out: WebhookRegistered = { webhook: infoOf(row), ...(secret ? { secret } : {}) };
  return reply(201, out);
}

export async function remove(
  ctx: PoolContext,
  req: Request,
  address: string,
  id: string,
): Promise<Response> {
  const t = treasuryOf(address);
  const raw = await readBody(req);
  const at = stamp(raw.at, ctx);
  const hook = await ctx.store.getWebhook(id);
  if (!hook || hook.treasury !== t.address || hook.network !== ctx.chain.network.name) {
    return fail("not_found", "This treasury has no webhook with this id.");
  }
  const signer = await requireSigner(ctx, "remove", t, hook.id, at, raw.proof);
  limited(ctx.limiters.webhookChanges.hit(t.address), "webhook changes for this treasury");
  await spendProof(ctx, "remove", t, hook.id, at, signer);
  await ctx.store.removeWebhook(id);
  return reply(200, { removed: id });
}

export async function listHooks(ctx: PoolContext, address: string): Promise<Response> {
  const t = treasuryOf(address);
  const rows = await ctx.store.webhooksOf(ctx.chain.network.name, t.address);
  const out: WebhookList = { items: rows.map(infoOf) };
  return reply(200, out);
}

export type { PoolError };
export { isRecord };
