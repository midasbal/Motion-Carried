import { createHmac } from "node:crypto";
import type { PoolContext } from "./context.js";
import { linkFor, render } from "./messages.js";
import { parseWebhookUrl, realIo, vetHost, WebhookRefused } from "./ssrf.js";
import type { ClaimedDelivery, DeliveryOutcome } from "./store.js";

/** Seconds to wait after the first, second, ... failed attempt. After the last one the event is given up on. */
export const BACKOFF_SECONDS: readonly number[] = [30, 120, 600, 3600, 21600];
export const MAX_ATTEMPTS = BACKOFF_SECONDS.length + 1;
const ATTEMPT_TIMEOUT_MS = 5000;
const LEASE_SECONDS = 60;
const BATCH = 16;
const ROUNDS = 4;

export interface DeliverResult {
  readonly sent: number;
  readonly retried: number;
  readonly gave_up: number;
  /** True when another run was already going and this call did nothing. */
  readonly skipped?: boolean;
}

/** The HMAC a json receiver recomputes: over the timestamp, a dot and the exact body. */
export const signBody = (secret: string, timestamp: number, body: string): string =>
  `v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;

async function attempt(ctx: PoolContext, d: ClaimedDelivery): Promise<DeliveryOutcome> {
  const { webhook: w, event } = d;
  if (w.events.length > 0 && !w.events.includes(event.type)) return { kind: "skip" };
  let label: string | undefined;
  if (w.labels) label = (await ctx.store.get(event.proposal))?.proposal.label;
  const link = linkFor(event, ctx.linkTemplate);
  const rendered = render(w.format, event, {
    ...(label === undefined ? {} : { label }),
    ...(link === undefined ? {} : { link }),
  });
  const rules = { allowLoopback: ctx.allowLoopbackWebhooks };
  const io = ctx.webhookIo ?? realIo;
  const at = ctx.now();
  const fail = (result: string, retryAfter = 0): DeliveryOutcome =>
    d.attempts + 1 >= MAX_ATTEMPTS
      ? { kind: "dead", result: `${result}; gave up` }
      : {
          kind: "retry",
          at: at + Math.max(BACKOFF_SECONDS[d.attempts] ?? 21600, Math.min(retryAfter, 3600)),
          result,
        };
  let address: string;
  let url: URL;
  try {
    // The same checks as at registration, on every delivery: a name can start pointing somewhere else.
    url = parseWebhookUrl(w.url, rules);
    address = await vetHost(url, io, rules);
  } catch (e) {
    if (e instanceof WebhookRefused) {
      return e.retryable
        ? fail(`refused: ${e.message}`)
        : { kind: "dead", result: `refused: ${e.message}` };
    }
    throw e;
  }
  const headers: Record<string, string> = {
    "content-type": rendered.contentType,
    "user-agent": "Motion-Carried-Pool",
    "x-mc-event-id": event.id,
    "x-mc-event-type": event.type,
    "x-mc-delivery-attempt": String(d.attempts + 1),
    "x-mc-timestamp": String(at),
  };
  if (w.format === "json" && w.secret)
    headers["x-mc-signature"] = signBody(w.secret, at, rendered.body);
  try {
    const res = await io.send({
      url,
      address,
      headers,
      body: rendered.body,
      timeoutMs: ATTEMPT_TIMEOUT_MS,
    });
    if (res.status >= 200 && res.status < 300) return { kind: "ok", result: `http ${res.status}` };
    if (res.status === 404 || res.status === 410) {
      return {
        kind: "dead",
        result: `http ${res.status}`,
        disable: "The receiver says this webhook no longer exists",
      };
    }
    if (res.status === 429 || res.status === 408 || res.status >= 500) {
      return fail(`http ${res.status}`, res.retryAfter ?? 0);
    }
    if (res.status >= 300 && res.status < 400) {
      return { kind: "dead", result: `http ${res.status} (redirects are not followed)` };
    }
    return { kind: "dead", result: `http ${res.status}` };
  } catch (e) {
    return fail(
      e instanceof Error && e.message === "timeout" ? "no answer in time" : "connection failed",
    );
  }
}

/**
 * The delivery loop: claim what is due, send with bounded concurrency, record each outcome. It
 * never overlaps itself in one process (a second call returns at once), and a claimed delivery is
 * held for a minute so another process does not send it too.
 */
export function makeDeliverer(ctx: PoolContext): () => Promise<DeliverResult> {
  let running = false;
  return async () => {
    if (running) return { sent: 0, retried: 0, gave_up: 0, skipped: true };
    running = true;
    let sent = 0;
    let retried = 0;
    let gaveUp = 0;
    try {
      for (let round = 0; round < ROUNDS; round++) {
        const batch = await ctx.store.claimDeliveries(ctx.now(), BATCH, LEASE_SECONDS);
        if (batch.length === 0) break;
        let next = 0;
        const worker = async (): Promise<void> => {
          for (;;) {
            const d = batch[next++];
            if (!d) return;
            let outcome: DeliveryOutcome;
            try {
              outcome = await attempt(ctx, d);
            } catch (e) {
              console.error(
                "delivery: unexpected failure:",
                e instanceof Error ? e.message : String(e),
              );
              outcome = { kind: "retry", at: ctx.now() + 60, result: "internal error" };
            }
            await ctx.store.finishDelivery(d.id, outcome, ctx.now());
            if (outcome.kind === "ok") sent += 1;
            else if (outcome.kind === "retry") retried += 1;
            else if (outcome.kind === "dead") gaveUp += 1;
          }
        };
        await Promise.all(
          Array.from({ length: Math.min(ctx.lim.deliveryConcurrency, batch.length) }, worker),
        );
        if (batch.length < BATCH) break;
      }
      return { sent, retried, gave_up: gaveUp };
    } finally {
      running = false;
    }
  };
}
