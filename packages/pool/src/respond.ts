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

export const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type, if-none-match",
  "access-control-expose-headers": "etag, retry-after",
  "access-control-max-age": "600",
};

export const BASE_HEADERS = {
  ...CORS,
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

/** Read a JSON object body of at most POOL_LIMITS.bodyBytes. */
export async function readBody(req: Request): Promise<Json> {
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

/** The client's address: the peer, or with trusted proxies the entry the nearest trusted proxy appended. */
export function clientAddress(req: Request, peer: string | undefined, trustedHops: number): string {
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
