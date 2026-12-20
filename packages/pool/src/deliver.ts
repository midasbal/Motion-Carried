import { createHmac } from "node:crypto";
import { TokenBuckets } from "./buckets.js";
import type { PoolContext } from "./context.js";
import { hostKeyOf } from "./hostkey.js";
import { FIXED } from "./limits.js";
import { linkFor, render } from "./messages.js";
import { parseWebhookUrl, realIo, vetHostAll, WebhookRefused } from "./ssrf.js";
import type { ClaimedDelivery, DeliveryOutcome } from "./store.js";

/** Seconds to wait after the first, second, ... failed attempt. After the last one the event is given up on. */
export const BACKOFF_SECONDS: readonly number[] = [30, 120, 600, 3600, 21600];
export const MAX_ATTEMPTS = BACKOFF_SECONDS.length + 1;

/** The clocks of one delivery attempt, in milliseconds, and the send limit per receiver. */
export interface DeliveryTuning {
  /** Name resolution. The system resolver has no deadline of its own, so this one is ours. */
  readonly dnsMs: number;
  /** One connection: connect, send and read the start of the answer. */
  readonly sendMs: number;
  /** The whole attempt: resolve, then every address tried, so one slow receiver cannot hold a worker long. */
  readonly attemptMs: number;
  /** Sends to one receiver at once, before it has to wait for the next one to be allowed. */
  readonly hostBurst: number;
  /** Seconds between one more allowed send to the same receiver. */
  readonly hostRefillSeconds: number;
}

export const DEFAULT_TUNING: DeliveryTuning = {
  dnsMs: 3000,
  sendMs: 5000,
  attemptMs: 10000,
  hostBurst: 10,
  hostRefillSeconds: 6,
};

export interface DeliverResult {
  readonly sent: number;
  readonly retried: number;
  readonly gave_up: number;
  /** Held back by the send limit or a slow host, without using an attempt. */
  readonly deferred: number;
  /** True when another run was already going and this call did nothing. */
  readonly skipped?: boolean;
}

/** The HMAC a json receiver recomputes: over the timestamp, a dot and the exact body. */
export const signBody = (secret: string, timestamp: number, body: string): string =>
  `v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;

interface Attempted {
  readonly outcome: DeliveryOutcome;
  /** The host did not answer in time (or at all): leave its other deliveries in this run for later. */
  readonly slow: boolean;
}

const NO_ANSWER = "no answer in time";

async function attempt(
  ctx: PoolContext,
  d: ClaimedDelivery,
  t: DeliveryTuning,
  buckets: TokenBuckets,
): Promise<Attempted> {
  const { webhook: w, event } = d;
  if (w.events.length > 0 && !w.events.includes(event.type)) {
    return { outcome: { kind: "skip" }, slow: false };
  }
  const at = ctx.now();
  const fail = (result: string, retryAfter = 0): DeliveryOutcome =>
    d.attempts + 1 >= MAX_ATTEMPTS
      ? { kind: "dead", result: `${result}; gave up` }
      : {
          kind: "retry",
          at: at + Math.max(BACKOFF_SECONDS[d.attempts] ?? 21600, Math.min(retryAfter, 3600)),
          result,
        };
  // One clock for everything after this line: label lookup, name resolution and every connection.
  const live = { on: true };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Attempted>((resolve) => {
    timer = setTimeout(() => {
      // The late work is told to stop, so it cannot send after its outcome was recorded as a failure.
      live.on = false;
      resolve({ outcome: fail(NO_ANSWER), slow: true });
    }, t.attemptMs);
  });
  try {
    return await Promise.race([run(ctx, d, t, buckets, at, fail, live), late]);
  } finally {
    clearTimeout(timer);
  }
}

async function run(
  ctx: PoolContext,
  d: ClaimedDelivery,
  t: DeliveryTuning,
  buckets: TokenBuckets,
  at: number,
  fail: (result: string, retryAfter?: number) => DeliveryOutcome,
  live: { on: boolean },
): Promise<Attempted> {
  const { webhook: w, event } = d;
  const done = (outcome: DeliveryOutcome, slow = false): Attempted => ({ outcome, slow });
  let label: string | undefined;
  if (w.labels) label = (await ctx.store.get(event.proposal))?.proposal.label;
  const link = linkFor(event, ctx.linkTemplate);
  const rendered = render(w.format, event, {
    ...(label === undefined ? {} : { label }),
    ...(link === undefined ? {} : { link }),
  });
  const rules = { allowLoopback: ctx.allowLoopbackWebhooks };
  const io = ctx.webhookIo ?? realIo;
  const hostKey = hostKeyOf(w.url);

  // The send limit for this receiver comes first: it is the cheapest check and stops a flood early.
  const turn = buckets.take(hostKey);
  if (!turn.ok) {
    return done({
      kind: "defer",
      at: at + turn.waitSeconds,
      result: "waiting: too many sends to this host just now",
    });
  }
  let addresses: readonly string[];
  let url: URL;
  try {
    // The same checks as at registration, on every delivery: a name can start pointing somewhere else.
    url = parseWebhookUrl(w.url, rules);
    addresses = await vetHostAll(url, io, { ...rules, dnsDeadlineMs: t.dnsMs });
  } catch (e) {
    buckets.give(hostKey);
    if (e instanceof WebhookRefused) {
      return done(
        e.retryable
          ? fail(`refused: ${e.message}`)
          : { kind: "dead", result: `refused: ${e.message}` },
        e.retryable,
      );
    }
    throw e;
  }
  if (!live.on) return done(fail(NO_ANSWER), true);
  // Many names can point at one machine, so the machine has its own limit too.
  const first = addresses[0] as string;
  const machine = buckets.take(`ip:${first}`);
  if (!machine.ok) {
    buckets.give(hostKey);
    return done({
      kind: "defer",
      at: at + machine.waitSeconds,
      result: "waiting: too many sends to this address just now",
    });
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
  // Every vetted address in turn: a name often has an address that does not answer next to one that does.
  const started = Date.now();
  let timedOut = false;
  for (const address of addresses) {
    const left = t.attemptMs - (Date.now() - started);
    if (left <= 0 || !live.on) break;
    try {
      const res = await io.send({
        url,
        address,
        headers,
        body: rendered.body,
        timeoutMs: Math.min(t.sendMs, left),
      });
      return done(outcomeOf(res, fail));
    } catch (e) {
      timedOut = e instanceof Error && e.message === "timeout";
    }
  }
  return done(fail(timedOut ? NO_ANSWER : "connection failed"), true);
}

function outcomeOf(
  res: { readonly status: number; readonly retryAfter?: number },
  fail: (result: string, retryAfter?: number) => DeliveryOutcome,
): DeliveryOutcome {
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
}

/** The host name of a delivery's hook, for "one at a time per host". */
function hostOf(d: ClaimedDelivery): string {
  try {
    return new URL(d.webhook.url).hostname;
  } catch {
    return "";
  }
}

/**
 * The delivery loop: claim what is due, send with bounded concurrency, record each outcome. It
 * never overlaps itself in one process (a second call returns at once), and a claimed delivery is
 * held for a minute so another process does not send it too. Within a run, a host has at most one
 * delivery in flight, and a host that did not answer is left alone until the next run, so one
 * slow receiver cannot use up the workers.
 */
export function makeDeliverer(
  ctx: PoolContext,
  tuning: Partial<DeliveryTuning> = {},
): () => Promise<DeliverResult> {
  const t: DeliveryTuning = { ...DEFAULT_TUNING, ...tuning };
  const buckets = new TokenBuckets(t.hostBurst, t.hostRefillSeconds, ctx.now);
  let running = false;
  return async () => {
    if (running) return { sent: 0, retried: 0, gave_up: 0, deferred: 0, skipped: true };
    running = true;
    let sent = 0;
    let retried = 0;
    let gaveUp = 0;
    let deferred = 0;
    try {
      for (let round = 0; round < FIXED.deliveryRounds; round++) {
        const batch = await ctx.store.claimDeliveries(
          ctx.now(),
          FIXED.deliveryBatch,
          FIXED.deliveryLeaseSeconds,
        );
        if (batch.length === 0) break;
        const pending = [...batch];
        const inFlight = new Set<string>();
        const slow = new Set<string>();
        let waiting: (() => void)[] = [];
        const wake = (): void => {
          const w = waiting;
          waiting = [];
          for (const f of w) f();
        };
        const worker = async (): Promise<void> => {
          for (;;) {
            if (pending.length === 0) return;
            const i = pending.findIndex((x) => !inFlight.has(hostOf(x)));
            if (i < 0) {
              // Every waiting delivery is for a host that is busy: wait for one to finish.
              await new Promise<void>((r) => waiting.push(r));
              continue;
            }
            const [d] = pending.splice(i, 1) as [ClaimedDelivery];
            const host = hostOf(d);
            inFlight.add(host);
            try {
              let outcome: DeliveryOutcome;
              if (slow.has(host)) {
                outcome = {
                  kind: "defer",
                  at: ctx.now() + 30,
                  result: "waiting: this host did not answer a moment ago",
                };
              } else {
                try {
                  const r = await attempt(ctx, d, t, buckets);
                  outcome = r.outcome;
                  if (r.slow) slow.add(host);
                } catch (e) {
                  console.error(
                    "delivery: unexpected failure:",
                    e instanceof Error ? e.message : String(e),
                  );
                  outcome = { kind: "retry", at: ctx.now() + 60, result: "internal error" };
                }
              }
              await ctx.store.finishDelivery(d.id, outcome, ctx.now());
              if (outcome.kind === "ok") sent += 1;
              else if (outcome.kind === "retry") retried += 1;
              else if (outcome.kind === "dead") gaveUp += 1;
              else if (outcome.kind === "defer") deferred += 1;
            } finally {
              inFlight.delete(host);
              wake();
            }
          }
        };
        await Promise.all(
          Array.from({ length: Math.min(ctx.lim.deliveryConcurrency, batch.length) }, worker),
        );
        if (batch.length < FIXED.deliveryBatch) break;
      }
      return { sent, retried, gave_up: gaveUp, deferred };
    } finally {
      running = false;
    }
  };
}
