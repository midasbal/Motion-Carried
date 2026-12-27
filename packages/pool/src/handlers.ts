import { PoolError, PROPOSAL_ID_PATTERN } from "@motion-carried/core";
import {
  limited,
  makeContext,
  type PoolContext,
  type PoolOptions,
  type RequestContext,
  UnknownAddress,
} from "./context.js";
import { type DeliverResult, makeDeliverer } from "./deliver.js";
import { type IndexResult, makeIndexer } from "./index-books.js";
import { clientAddress, fail, reply, strangerKey, withCors } from "./respond.js";
import { routesAt } from "./routes/table.js";
import { StoreConflict } from "./store.js";
import { makeSweep, type SweepResult } from "./sweep.js";

export {
  DEFAULT_LIMITS,
  type PoolOptions,
  type RequestContext,
  type RuntimeLimits,
} from "./context.js";
export type { DeliverResult } from "./deliver.js";
export type { IndexResult } from "./index-books.js";
export type { SweepResult } from "./sweep.js";

export interface Pool {
  handle(req: Request, ctx?: RequestContext): Promise<Response>;
  /**
   * Delete old proposals that never got an approval, check open proposals against the chain, and
   * revoke the read tokens of signers who are no longer signers.
   */
  sweep(): Promise<SweepResult>;
  /** Send the webhook deliveries that are due. Never overlaps itself. */
  deliver(): Promise<DeliverResult>;
  /** Bring the books of the treasuries that have waited longest up to date. Never overlaps itself. */
  index(): Promise<IndexResult>;
}

/**
 * The pool as a function from Request to Response. The routes are listed in routes/table.ts, the chain checks in
 * refresh.ts and sweep.ts, the shared state in context.ts, and the wire format is described once,
 * at the top of the core package's pool/wire.ts.
 */
/** A request slower than this is written to the log. */
const SLOW_REQUEST_MS = 8_000;

export function createPool(opts: PoolOptions): Pool {
  const ctx: PoolContext = makeContext(opts);

  async function dispatch(req: Request, peer: string | undefined): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { status: 204 });
    const ip = clientAddress(req, peer, ctx.trustedHops, ctx.clientIpHeader);
    const write = req.method === "POST" || req.method === "DELETE";
    // A browser always names the page a write comes from. One that is not an allowed page is not
    // answered, even when the request needed no preflight. Programs send no Origin.
    const origin = req.headers.get("origin");
    if (write && origin !== null && !ctx.allowedOrigins.includes(origin)) {
      fail("bad_request", "Writes from a web page are accepted from this pool's own web app only.");
    }
    limited(
      write ? ctx.limiters.writes.hit(ip) : ctx.limiters.reads.hit(ip),
      write ? "writes from this address" : "requests from this address",
    );
    const at = routesAt(url.pathname.replace(/\/+$/, ""));
    const id = at[0]?.params.id;
    if (id !== undefined && !PROPOSAL_ID_PATTERN.test(id))
      return fail("bad_request", "A proposal id is 64 hexadecimal characters.");
    // A monitor that probes with HEAD gets the health route's answer without its body.
    const head = req.method === "HEAD" && url.pathname.replace(/\/+$/, "") === "/v1/health";
    const found = at.find((x) => x.route.method === (head ? "GET" : req.method));
    if (!found) return fail("not_found", "There is nothing at this address.");
    // A signed change that names a treasury makes the pool read it from the network before it can
    // tell whether the key is a signer. An address that keeps sending keys that are not is
    // stopped here for the rest of the minute, before another read is spent on it.
    if (write && ctx.limiters.strangerProofs.blocked(strangerKey(ip))) {
      limited(
        { ok: false, retryAfter: ctx.limiters.strangerProofs.wait(strangerKey(ip)) },
        "requests from keys that are not signers from this address",
      );
    }
    try {
      const answer = await found.route.run({
        ctx,
        req,
        url,
        ip,
        param: (name) => found.params[name] ?? "",
      });
      return head ? new Response(null, { status: answer.status, headers: answer.headers }) : answer;
    } catch (e) {
      if (
        (e instanceof PoolError && e.code === "not_a_signer") ||
        (write && e instanceof UnknownAddress)
      )
        ctx.limiters.strangerProofs.hit(strangerKey(ip));
      throw e;
    }
  }

  async function handle(req: Request, rc: RequestContext = {}): Promise<Response> {
    const started = Date.now();
    const answer = withCors(req, await handleInner(req, rc), ctx.allowedOrigins);
    const took = Date.now() - started;
    // A request that waits on a node that is behind can take half a minute; say so, so a slow answer has a reason on record.
    if (took >= SLOW_REQUEST_MS) {
      console.error(
        `slow request: ${req.method} ${new URL(req.url).pathname} took ${(took / 1000).toFixed(1)} s`,
      );
    }
    return answer;
  }

  async function handleInner(req: Request, rc: RequestContext): Promise<Response> {
    try {
      return await dispatch(req, rc.ip);
    } catch (e) {
      if (e instanceof PoolError) {
        return reply(
          e.status,
          {
            error: {
              code: e.code,
              message: e.message,
              ...(e.details ? { details: e.details } : {}),
            },
          },
          e.code === "rate_limited" ? { "retry-after": String(e.details?.retryAfter ?? 1) } : {},
        );
      }
      if (e instanceof StoreConflict) {
        return reply(409, {
          error: {
            code: "wrong_state",
            message: "The proposal changed while it was being updated. Try again.",
          },
        });
      }
      console.error("pool error:", e instanceof Error ? e.message : String(e));
      return reply(500, {
        error: {
          code: "internal",
          message: "The pool failed on its side. Nothing was changed; try again later.",
        },
      });
    }
  }

  const deliver = makeDeliverer(ctx);
  // After a change, look at the queue soon rather than at the next timer tick. One pending call at most.
  let soon: ReturnType<typeof setTimeout> | undefined;
  ctx.kick = () => {
    if (opts.autoDeliver === false) return;
    if (soon !== undefined) return;
    soon = setTimeout(() => {
      soon = undefined;
      deliver().catch((e: unknown) =>
        console.error("delivery failed:", e instanceof Error ? e.message : String(e)),
      );
    }, 100);
    soon.unref();
  };

  const index = makeIndexer(ctx);
  let indexSoon: ReturnType<typeof setTimeout> | undefined;
  ctx.wake = () => {
    if (opts.autoDeliver === false || indexSoon !== undefined || !ctx.books) return;
    indexSoon = setTimeout(() => {
      indexSoon = undefined;
      index().catch((e: unknown) =>
        console.error("indexing failed:", e instanceof Error ? e.message : String(e)),
      );
    }, 200);
    indexSoon.unref();
  };

  return { handle, sweep: makeSweep(ctx), deliver, index };
}
