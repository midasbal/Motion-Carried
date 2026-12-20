import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { READ_TOKEN_PATTERN, READ_TOKENS_PER_REQUEST } from "@motion-carried/core";
import { ensurePrivateDirectory, replaceAtomically } from "./files.js";

/**
 * The read tokens this machine holds, one small file in the state directory (mode 600, in a
 * directory of mode 700 when this program made it). A token is a bearer secret: it is read here
 * and sent to the pool it was issued by, shown once when it is issued, and never printed again.
 * A feed token is a URL for a feed reader and is not kept here.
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

const fileOf = (dir: string): string => join(dir, "read-tokens.json");

/** The file is a few lines per token; anything near this size is not one. */
const MAX_FILE_BYTES = 1024 * 1024;

/** One spelling of a pool's address, so `HTTPS://Pool.example/` and `https://pool.example` are the same pool. */
export function poolKey(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return url.replace(/\/+$/, "");
  }
}

const isEntry = (e: unknown): e is StoredReadToken => {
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

/**
 * Every token in the file. A file that is too large, is not JSON or is not a list of tokens is a
 * plain error naming it, never read as empty: the next save would write over tokens a person could
 * still repair by hand.
 */
export function loadReadTokens(dir: string): StoredReadToken[] {
  const f = fileOf(dir);
  if (!existsSync(f)) return [];
  const unreadable = (why: string): Error =>
    new Error(
      `The read token file ${f} could not be read (${why}). Fix or move that file; nothing in it was changed.`,
    );
  if (statSync(f).size > MAX_FILE_BYTES) throw unreadable("it is far larger than such a file");
  let j: unknown;
  try {
    j = JSON.parse(readFileSync(f, "utf8"));
  } catch (e) {
    throw unreadable(e instanceof Error ? e.message : String(e));
  }
  const list = (j as { tokens?: unknown } | null)?.tokens;
  if (!Array.isArray(list) || !list.every(isEntry))
    throw unreadable('"tokens" is not a list of tokens');
  return list;
}

const inScope = (t: StoredReadToken, s: TokenScope): boolean =>
  t.pool === s.pool &&
  t.network === s.network &&
  (s.treasury === undefined || t.treasury === s.treasury);

/** The tokens in a scope that have not expired, newest first, at most what one request may carry. */
export function readTokensFor(dir: string, scope: TokenScope, now: number): StoredReadToken[] {
  return loadReadTokens(dir)
    .filter((t) => inScope(t, scope) && t.expiresAt > now)
    .sort((a, b) => b.issuedAt - a.issuedAt)
    .slice(0, READ_TOKENS_PER_REQUEST);
}

function write(dir: string, tokens: readonly StoredReadToken[]): void {
  ensurePrivateDirectory(dir);
  replaceAtomically(
    fileOf(dir),
    `${JSON.stringify({ format: "motion-carried-read-tokens", version: 1, tokens }, null, 2)}\n`,
  );
}

/** Keep a token, replacing one with the same id at the same pool (the same token may be kept for two pools), and drop the ones that have expired. */
export function saveReadToken(dir: string, entry: StoredReadToken, now: number): void {
  const kept = loadReadTokens(dir).filter(
    (t) => t.expiresAt > now && !(t.id === entry.id && t.pool === entry.pool),
  );
  write(dir, [...kept, entry]);
}

/** Forget one token by id, or every token of the scope's treasury when no id is given. Says whether any was held. */
export function forgetReadTokens(dir: string, scope: TokenScope, id?: string): boolean {
  const all = loadReadTokens(dir);
  const left = all.filter((t) => !(inScope(t, scope) && (id === undefined || t.id === id)));
  if (left.length === all.length) return false;
  write(dir, left);
  return true;
}
