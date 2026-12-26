import type { PoolContext } from "../context.js";
import { cancel, withdraw } from "./actions.js";
import { approvals } from "./approvals.js";
import { bookStatus, movements, registerBook, statement } from "./books.js";
import { create } from "./create.js";
import { executions } from "./executions.js";
import { events, feed } from "./feed.js";
import { issue, listTokens, revoke, setPrivate } from "./private.js";
import { byTransaction, getOne, health, list } from "./read.js";
import { listHooks, register, remove } from "./webhooks.js";

/** What a route is handed: the request, who it is from, and the parts of its path. */
export interface Call {
  readonly ctx: PoolContext;
  readonly req: Request;
  readonly url: URL;
  readonly ip: string;
  /** The value of a `{name}` part of the route's path. */
  readonly param: (name: string) => string;
}

export interface Route {
  readonly method: "GET" | "POST" | "DELETE";
  /** The path with its parameters in braces, as openapi.json writes it. */
  readonly path: string;
  readonly run: (call: Call) => Response | Promise<Response>;
}

const address = (c: Call): string => c.param("address");

/**
 * Every address the pool answers, and nothing else is answered. openapi.json at the root of the
 * repository describes the same list, and a test fails when the two differ.
 */
export const ROUTES: readonly Route[] = [
  { method: "GET", path: "/v1/health", run: (c) => health(c.ctx, c.req, c.ip) },
  { method: "GET", path: "/v1/proposals", run: (c) => list(c.ctx, c.req, c.url) },
  { method: "POST", path: "/v1/proposals", run: (c) => create(c.ctx, c.req, c.ip) },
  {
    method: "GET",
    path: "/v1/proposals/{id}",
    run: (c) => getOne(c.ctx, c.req, c.ip, c.param("id")),
  },
  {
    method: "POST",
    path: "/v1/proposals/{id}/approvals",
    run: (c) => approvals(c.ctx, c.req, c.ip, c.param("id")),
  },
  {
    method: "POST",
    path: "/v1/proposals/{id}/executions",
    run: (c) => executions(c.ctx, c.req, c.ip, c.param("id")),
  },
  {
    method: "POST",
    path: "/v1/proposals/{id}/cancel",
    run: (c) => cancel(c.ctx, c.req, c.param("id")),
  },
  {
    method: "POST",
    path: "/v1/proposals/{id}/withdraw",
    run: (c) => withdraw(c.ctx, c.req, c.param("id")),
  },
  {
    method: "GET",
    path: "/v1/transactions/{hash}",
    run: (c) => byTransaction(c.ctx, c.req, c.ip, c.param("hash")),
  },
  { method: "POST", path: "/v1/treasuries", run: (c) => registerBook(c.ctx, c.req, c.ip) },
  {
    method: "GET",
    path: "/v1/treasuries/{address}/books",
    run: (c) => bookStatus(c.ctx, c.req, address(c)),
  },
  {
    method: "GET",
    path: "/v1/treasuries/{address}/movements",
    run: (c) => movements(c.ctx, c.req, address(c), c.url),
  },
  {
    method: "GET",
    path: "/v1/treasuries/{address}/statement",
    run: (c) => statement(c.ctx, c.req, c.ip, address(c)),
  },
  {
    method: "GET",
    path: "/v1/treasuries/{address}/feed.atom",
    run: (c) => feed(c.ctx, c.req, address(c)),
  },
  {
    method: "GET",
    path: "/v1/treasuries/{address}/events",
    run: (c) => events(c.ctx, c.req, address(c), c.url),
  },
  {
    method: "GET",
    path: "/v1/treasuries/{address}/webhooks",
    run: (c) => listHooks(c.ctx, c.req, address(c)),
  },
  {
    method: "POST",
    path: "/v1/treasuries/{address}/webhooks",
    run: (c) => register(c.ctx, c.req, address(c)),
  },
  {
    method: "DELETE",
    path: "/v1/treasuries/{address}/webhooks/{hookId}",
    run: (c) => remove(c.ctx, c.req, address(c), c.param("hookId")),
  },
  {
    method: "POST",
    path: "/v1/treasuries/{address}/private",
    run: (c) => setPrivate(c.ctx, c.req, address(c), true),
  },
  {
    method: "DELETE",
    path: "/v1/treasuries/{address}/private",
    run: (c) => setPrivate(c.ctx, c.req, address(c), false),
  },
  {
    method: "GET",
    path: "/v1/treasuries/{address}/read-tokens",
    run: (c) => listTokens(c.ctx, c.req, address(c)),
  },
  {
    method: "POST",
    path: "/v1/treasuries/{address}/read-tokens",
    run: (c) => issue(c.ctx, c.req, address(c)),
  },
  {
    method: "DELETE",
    path: "/v1/treasuries/{address}/read-tokens/{tokenId}",
    run: (c) => revoke(c.ctx, c.req, address(c), c.param("tokenId")),
  },
];

/** What a path part may be. The other parts are checked by their route. */
const SHAPES: Readonly<Record<string, string>> = {
  hookId: "[0-9a-f]{32}",
  tokenId: "[0-9a-f]{16}",
};

const COMPILED = ROUTES.map((route) => {
  const names: string[] = [];
  const pattern = route.path.replace(/\./g, "\\.").replace(/\{(\w+)\}/g, (_, name: string) => {
    names.push(name);
    return `(${SHAPES[name] ?? "[^/]+"})`;
  });
  return { route, names, pattern: new RegExp(`^${pattern}$`) };
});

/** The routes whose path fits, whatever their method, each with the values of its path parts. */
export function routesAt(path: string): { route: Route; params: Record<string, string> }[] {
  return COMPILED.flatMap(({ route, names, pattern }) => {
    const found = pattern.exec(path);
    if (!found) return [];
    const params = Object.fromEntries(names.map((n, i) => [n, found[i + 1] ?? ""]));
    return [{ route, params }];
  });
}
