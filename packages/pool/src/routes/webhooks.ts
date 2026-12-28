import { randomBytes } from "node:crypto";
import {
  EVENT_TYPES,
  type EventType,
  toHex,
  WEBHOOK_FORMATS,
  type WebhookFormat,
  type WebhookInfo,
  type WebhookList,
  type WebhookRegistered,
  webhookMessage,
} from "@motion-carried/core";
import { treasuryOf } from "../address.js";
import { readAccess } from "../auth.js";
import { limited, type PoolContext } from "../context.js";
import { newFingerprintTag } from "../hostkey.js";
import { FIXED } from "../limits.js";
import { fail, readBody, reply } from "../respond.js";
import {
  fingerprintOf,
  parseWebhookUrl,
  realIo,
  urlDigest,
  vetHost,
  WebhookRefused,
} from "../ssrf.js";
import { WebhookCapReached, type WebhookRow } from "../store.js";
import { proofKey, proofTime, requireSigner, spendProof } from "./signer-proof.js";

export const infoOf = (w: WebhookRow): WebhookInfo => ({
  id: w.id,
  fingerprint: w.fingerprint,
  format: w.format,
  events: w.events,
  includeLabels: w.labels,
  status: w.status,
  ...(w.reason === undefined ? {} : { reason: w.reason }),
  createdAt: w.createdAt,
  ...(w.rotatedAt === undefined ? {} : { rotatedAt: w.rotatedAt }),
  ...(w.lastAt === undefined
    ? {}
    : { last: { at: w.lastAt, ok: w.lastOk === true, result: w.lastResult ?? "" } }),
});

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
  const at = proofTime(raw.at, ctx);
  let url: URL;
  try {
    url = parseWebhookUrl(raw.url, rules);
  } catch (e) {
    if (e instanceof WebhookRefused) return fail("invalid_webhook", e.message);
    throw e;
  }
  const digest = urlDigest(url.toString());
  // Proof and membership first: a stranger costs the treasury none of its budget.
  const signer = await requireSigner(
    ctx,
    t,
    webhookMessage("register", {
      network: ctx.chain.network.name,
      treasury: t.address,
      target: digest,
      at,
    }),
    raw.proof,
  );
  limited(ctx.limiters.webhookChanges.hit(t.address), "webhook changes for this treasury");
  try {
    await vetHost(url, ctx.webhookIo ?? realIo, rules);
  } catch (e) {
    if (e instanceof WebhookRefused) return fail("invalid_webhook", e.message);
    throw e;
  }
  await spendProof(
    ctx,
    proofKey("register", ctx.chain.network.name, t.address, digest, at, signer),
    at,
  );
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
      {
        perTreasury: ctx.lim.webhooksPerTreasury,
        perHost: FIXED.webhooksPerHost,
        perHostPerTreasury: FIXED.webhooksPerHostPerTreasury,
      },
      signer,
    );
  } catch (e) {
    if (e instanceof WebhookCapReached) {
      return fail(
        "wrong_state",
        e.scope === "treasury"
          ? `This treasury already has ${e.limit} webhooks. Remove one first.`
          : e.scope === "host-treasury"
            ? `This treasury already has ${e.limit} webhooks at that host. Remove one first, or use another receiver.`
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
  const at = proofTime(raw.at, ctx);
  const hook = await ctx.store.getWebhook(id);
  if (!hook || hook.treasury !== t.address || hook.network !== ctx.chain.network.name) {
    return fail("not_found", "This treasury has no webhook with this id.");
  }
  const signer = await requireSigner(
    ctx,
    t,
    webhookMessage("remove", {
      network: ctx.chain.network.name,
      treasury: t.address,
      target: hook.id,
      at,
    }),
    raw.proof,
  );
  limited(ctx.limiters.webhookChanges.hit(t.address), "webhook changes for this treasury");
  await spendProof(
    ctx,
    proofKey("remove", ctx.chain.network.name, t.address, hook.id, at, signer),
    at,
  );
  await ctx.store.removeWebhook(id, { by: signer, at: ctx.now() });
  return reply(200, { removed: id });
}

export async function listHooks(
  ctx: PoolContext,
  req: Request,
  address: string,
): Promise<Response> {
  const t = treasuryOf(address);
  const rows = (await readAccess(ctx, req).may(t.address))
    ? await ctx.store.webhooksOf(ctx.chain.network.name, t.address)
    : [];
  const out: WebhookList = { items: rows.map(infoOf) };
  return reply(200, out);
}
