import {
  canonicalJson,
  POOL_LIMITS,
  PoolError,
  type PoolErrorCode,
  utf8,
} from "@motion-carried/core";

export type Json = Record<string, unknown>;

export const isRecord = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Where the web app is served from, and the local dev and preview ports. */
export const DEFAULT_ALLOWED_ORIGINS: readonly string[] = [
  "https://motion-carried.vercel.app",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:4173",
  "http://127.0.0.1:4173",
];

const CORS_COMMON = {
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers": "content-type, if-none-match",
  "access-control-expose-headers": "etag, retry-after",
  "access-control-max-age": "600",
};

/**
 * Cross-origin rules. Reads are open to every origin: everything a pool serves is public data that a
 * client verifies itself, a read carries no credentials, and CORS is not an access control (any
 * server-side program can read the same answers), so restricting reads would only break other
 * front ends and self-hosted copies of the web app. Writes (POST, DELETE) are answered for the allowed
 * origins only. Refusing the preflight alone is not enough: a "simple" request (a form or a
 * text/plain POST) is sent without any preflight. So a write must also be sent as application/json
 * (which a cross-site page cannot do without a preflight) and one carrying an Origin that is not
 * listed is refused outright (see readBody and the dispatch in handlers.ts). Every write also needs
 * a signature or a creation proof, so this guards the visitor's address and limits, not the data.
 */
export function corsHeaders(
  origin: string | null,
  method: string,
  allowed: readonly string[],
): Record<string, string> {
  if (method !== "POST" && method !== "DELETE") {
    return { ...CORS_COMMON, "access-control-allow-origin": "*" };
  }
  if (origin !== null && allowed.includes(origin)) {
    return { ...CORS_COMMON, "access-control-allow-origin": origin, vary: "origin" };
  }
  return { vary: "origin" };
}

/** Add the cross-origin headers for this request to a finished answer. */
export function withCors(req: Request, res: Response, allowed: readonly string[]): Response {
  const asked =
    req.method === "OPTIONS"
      ? (req.headers.get("access-control-request-method")?.toUpperCase() ?? "GET")
      : req.method;
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(corsHeaders(req.headers.get("origin"), asked, allowed))) {
    headers.set(k, v);
  }
  return new Response(res.body, { status: res.status, headers });
}

export const BASE_HEADERS = {
  "access-control-expose-headers": CORS_COMMON["access-control-expose-headers"],
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

/** A JSON answer in canonical form, with the pool's standard headers. */
export function reply(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : canonicalJson(body), {
    status,
    headers: {
      ...BASE_HEADERS,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...extra,
    },
  });
}

/** Throw a refusal in the pool's one error format. */
export const fail = (
  code: PoolErrorCode,
  message: string,
  details?: Record<string, unknown>,
): never => {
  throw new PoolError(code, message, details);
};

export const etagOf = (version: number): string => `"${version}"`;

export const etagMatches = (req: Request, etag: string): boolean =>
  (req.headers.get("if-none-match") ?? "")
    .split(",")
    .some((t) => t.trim().replace(/^W\//, "") === etag);

export const notModified = (etag: string): Response =>
  new Response(null, { status: 304, headers: { ...BASE_HEADERS, etag } });

/**
 * Read a JSON object body of at most POOL_LIMITS.bodyBytes. The body must be declared as JSON: a
 * browser sends text/plain across origins without asking first (a "simple request"), so a body
 * that is not declared as JSON is refused rather than parsed.
 */
export async function readBody(req: Request): Promise<Json> {
  if (!/^application\/json\s*(;|$)/i.test(req.headers.get("content-type") ?? "")) {
    fail("bad_request", "Send the request body as application/json.");
  }
  const declared = Number(req.headers.get("content-length") ?? 0);
  if (declared > POOL_LIMITS.bodyBytes)
    fail("too_large", `A request may be at most ${POOL_LIMITS.bodyBytes} bytes.`);
  const text = await req.text();
  if (utf8(text).length > POOL_LIMITS.bodyBytes)
    fail("too_large", `A request may be at most ${POOL_LIMITS.bodyBytes} bytes.`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail("bad_request", "The request body is not valid JSON.");
  }
  if (!isRecord(parsed)) return fail("bad_request", "The request body must be a JSON object.");
  return parsed;
}

/**
 * The client's address. In order: a header the platform edge sets to exactly one address
 * (`clientIpHeader`, for example x-real-ip), then the entry that many trusted proxies from the right
 * of X-Forwarded-For, then the peer. Entries to the left of the trusted ones can be forged by the
 * client, so they are never used.
 */
/**
 * What a limiter counts as one client. An IPv6 address is a whole /64 to its owner (a home or a VPS
 * hands out the entire range), so a client that rotates addresses inside it stays one client. IPv4
 * and anything else is kept as it is. IPv4-mapped IPv6 is read as the IPv4 address.
 */
export function limiterKey(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped?.[1]) return mapped[1];
  if (!address.includes(":") || address.includes(".")) return address;
  const [head, tail = ""] = address.toLowerCase().split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups = address.includes("::")
    ? [...front, ...Array<string>(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back]
    : front;
  return `${groups
    .slice(0, 4)
    .map((g) => (g || "0").replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

export function clientAddress(
  req: Request,
  peer: string | undefined,
  trustedHops: number,
  clientIpHeader?: string,
): string {
  return limiterKey(rawClientAddress(req, peer, trustedHops, clientIpHeader));
}

function rawClientAddress(
  req: Request,
  peer: string | undefined,
  trustedHops: number,
  clientIpHeader?: string,
): string {
  if (clientIpHeader) {
    const value = req.headers.get(clientIpHeader)?.trim();
    if (value && value.length <= 64 && !value.includes(",")) return value;
  }
  if (trustedHops > 0) {
    const list = (req.headers.get("x-forwarded-for") ?? "")
      .split(",")
      .map((x) => x.trim())
      .filter((x) => x.length > 0);
    // Each trusted proxy appends the address it saw connect. Entries to the left of those can be
    // forged by the client, so the address is counted from the right and never taken from the left.
    const hop = list[list.length - trustedHops];
    if (hop) return hop;
  }
  return peer || "unknown";
}
