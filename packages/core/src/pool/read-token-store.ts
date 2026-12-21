import { READ_TOKEN_PATTERN, READ_TOKENS_PER_REQUEST } from "./wire.js";

/**
 * The read tokens a person holds, as the command line's file and the web app's browser storage
 * keep them: one entry per token, the pool it came from, the network and the treasury it reads.
 * Only the list rules live here (which entries apply, which are kept); where the list is kept is
 * the caller's business. A token is a bearer secret: it is sent to the pool that issued it and
 * never shown again once kept.
 */
export interface StoredReadToken {
  /** The pool it was issued by, as `poolKey` writes it. */
  readonly pool: string;
  readonly network: string;
  readonly treasury: string;
  readonly token: string;
  /** The token's public id, which `read-token list` and `revoke` name. */
  readonly id: string;
  /** The signer who issued it. */
  readonly issuer: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

/** Which tokens: a pool and network, and one treasury when it is known. */
export interface TokenScope {
  readonly pool: string;
  readonly network: string;
  readonly treasury?: string;
}

/** The `format` field of a file or storage value that holds a list of tokens. */
export const READ_TOKENS_FORMAT = "motion-carried-read-tokens";

/** One spelling of a pool's address, so `HTTPS://Pool.example/` and `https://pool.example` are the same pool. */
export function poolKey(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return url.replace(/\/+$/, "");
  }
}

export const isStoredReadToken = (e: unknown): e is StoredReadToken => {
  if (typeof e !== "object" || e === null) return false;
  const t = e as Record<string, unknown>;
  return (
    typeof t.pool === "string" &&
    typeof t.network === "string" &&
    typeof t.treasury === "string" &&
    typeof t.token === "string" &&
    READ_TOKEN_PATTERN.test(t.token) &&
    typeof t.id === "string" &&
    typeof t.issuer === "string" &&
    typeof t.issuedAt === "number" &&
    typeof t.expiresAt === "number"
  );
};

const inScope = (t: StoredReadToken, s: TokenScope): boolean =>
  t.pool === s.pool &&
  t.network === s.network &&
  (s.treasury === undefined || t.treasury === s.treasury);

/** The tokens in a scope that have not expired, newest first, at most what one request may carry. */
export function usableReadTokens(
  all: readonly StoredReadToken[],
  scope: TokenScope,
  now: number,
): StoredReadToken[] {
  return all
    .filter((t) => inScope(t, scope) && t.expiresAt > now)
    .sort((a, b) => b.issuedAt - a.issuedAt)
    .slice(0, READ_TOKENS_PER_REQUEST);
}

/** The list with a token kept: it replaces one with the same id at the same pool (the same token may be kept for two pools), and tokens that have expired are dropped. */
export function withReadToken(
  all: readonly StoredReadToken[],
  entry: StoredReadToken,
  now: number,
): StoredReadToken[] {
  return [
    ...all.filter((t) => t.expiresAt > now && !(t.id === entry.id && t.pool === entry.pool)),
    entry,
  ];
}

/** The list without one token by id, or without every token of the scope's treasury when no id is given. */
export function withoutReadTokens(
  all: readonly StoredReadToken[],
  scope: TokenScope,
  id?: string,
): StoredReadToken[] {
  return all.filter((t) => !(inScope(t, scope) && (id === undefined || t.id === id)));
}
