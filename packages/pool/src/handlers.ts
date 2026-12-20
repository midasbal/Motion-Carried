import { PoolError, PROPOSAL_ID_PATTERN } from "@motion-carried/core";
import {
  limited,
  makeContext,
  type PoolContext,
  type PoolOptions,
  type RequestContext,
} from "./context.js";
import { type DeliverResult, makeDeliverer } from "./deliver.js";
import { type IndexResult, makeIndexer } from "./index-books.js";
import { clientAddress, fail, reply, withCors } from "./respond.js";
import { cancel, withdraw } from "./routes/actions.js";
import { approvals } from "./routes/approvals.js";
import { bookStatus, movements, registerBook, statement } from "./routes/books.js";
import { create } from "./routes/create.js";
import { executions } from "./routes/executions.js";
import { events, feed } from "./routes/feed.js";
import { issue, listTokens, revoke, setPrivate } from "./routes/private.js";
import { byTransaction, getOne, health, list } from "./routes/read.js";
import { listHooks, register, remove } from "./routes/webhooks.js";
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
 * The pool as a function from Request to Response. The routes are in routes/, the chain checks in
 * refresh.ts and sweep.ts, the shared state in context.ts, and the wire format is described once,
 * at the top of the core package's pool/wire.ts.
 */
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
    const path = url.pathname.replace(/\/+$/, "");
    if (req.method === "GET" && path === "/v1/health") return health(ctx, req, ip);
    if (path === "/v1/proposals") {
      if (req.method === "POST") return create(ctx, req, ip);
      if (req.method === "GET") return list(ctx, req, url);
    }
    if (path === "/v1/treasuries" && req.method === "POST") return registerBook(ctx, req, ip);
    const bk = /^\/v1\/treasuries\/([^/]+)\/(books|movements|statement)$/.exec(path);
    if (bk && req.method === "GET") {
      const address = bk[1] ?? "";
      if (bk[2] === "books") return bookStatus(ctx, req, address);
      if (bk[2] === "movements") return movements(ctx, req, address, url);
      return statement(ctx, req, ip, address);
    }
    const tr =
      /^\/v1\/treasuries\/([^/]+)\/(feed\.atom|events|webhooks)(?:\/([0-9a-f]{32}))?$/.exec(path);
    if (tr) {
      const address = tr[1] ?? "";
      if (tr[2] === "feed.atom" && !tr[3] && req.method === "GET") return feed(ctx, req, address);
      if (tr[2] === "events" && !tr[3] && req.method === "GET")
        return events(ctx, req, address, url);
      if (tr[2] === "webhooks") {
        if (!tr[3] && req.method === "POST") return register(ctx, req, address);
        if (!tr[3] && req.method === "GET") return listHooks(ctx, req, address);
        if (tr[3] && req.method === "DELETE") return remove(ctx, req, address, tr[3]);
      }
    }
    const rt = /^\/v1\/treasuries\/([^/]+)\/(private|read-tokens)(?:\/([0-9a-f]{16}))?$/.exec(path);
    if (rt) {
      const address = rt[1] ?? "";
      if (rt[2] === "private" && !rt[3]) {
        if (req.method === "POST") return setPrivate(ctx, req, address, true);
        if (req.method === "DELETE") return setPrivate(ctx, req, address, false);
      }
      if (rt[2] === "read-tokens") {
        if (!rt[3] && req.method === "POST") return issue(ctx, req, address);
        if (!rt[3] && req.method === "GET") return listTokens(ctx, req, address);
        if (rt[3] && req.method === "DELETE") return revoke(ctx, req, address, rt[3]);
      }
    }
    const tx = /^\/v1\/transactions\/([^/]+)$/.exec(path);
    if (tx && req.method === "GET") return byTransaction(ctx, req, ip, tx[1] ?? "");
    const m = /^\/v1\/proposals\/([^/]+)(?:\/(approvals|executions|cancel|withdraw))?$/.exec(path);
    if (m) {
      const id = m[1] ?? "";
      if (!PROPOSAL_ID_PATTERN.test(id))
        return fail("bad_request", "A proposal id is 64 hexadecimal characters.");
      if (!m[2] && req.method === "GET") return getOne(ctx, req, ip, id);
      if (req.method === "POST") {
        if (m[2] === "approvals") return approvals(ctx, req, id);
        if (m[2] === "executions") return executions(ctx, req, ip, id);
        if (m[2] === "cancel") return cancel(ctx, req, id);
        if (m[2] === "withdraw") return withdraw(ctx, req, id);
      }
    }
    return fail("not_found", "There is nothing at this address.");
  }

  async function handle(req: Request, rc: RequestContext = {}): Promise<Response> {
    return withCors(req, await handleInner(req, rc), ctx.allowedOrigins);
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
