import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  isStoredReadToken,
  READ_TOKENS_FORMAT,
  type StoredReadToken,
  type TokenScope,
  usableReadTokens,
  withoutReadTokens,
  withReadToken,
} from "@motion-carried/core";
import { ensurePrivateDirectory, replaceAtomically } from "./files.js";

/**
 * The read tokens this machine holds, one small file in the state directory (mode 600, in a
 * directory of mode 700 when this program made it). A token is a bearer secret: it is read here
 * and sent to the pool it was issued by, shown once when it is issued, and never printed again.
 * A feed token is a URL for a feed reader and is not kept here. The list rules (which entries
 * apply, which are kept) are core's, shared with the web app; this file only reads and writes.
 */
export { poolKey, type StoredReadToken, type TokenScope } from "@motion-carried/core";

const fileOf = (dir: string): string => join(dir, "read-tokens.json");

/** The file is a few lines per token; anything near this size is not one. */
const MAX_FILE_BYTES = 1024 * 1024;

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
  if (!Array.isArray(list) || !list.every(isStoredReadToken))
    throw unreadable('"tokens" is not a list of tokens');
  return list;
}

/** The tokens in a scope that have not expired, newest first, at most what one request may carry. */
export function readTokensFor(dir: string, scope: TokenScope, now: number): StoredReadToken[] {
  return usableReadTokens(loadReadTokens(dir), scope, now);
}

function write(dir: string, tokens: readonly StoredReadToken[]): void {
  ensurePrivateDirectory(dir);
  replaceAtomically(
    fileOf(dir),
    `${JSON.stringify({ format: READ_TOKENS_FORMAT, version: 1, tokens }, null, 2)}\n`,
  );
}

/** Keep a token, replacing one with the same id at the same pool (the same token may be kept for two pools), and drop the ones that have expired. */
export function saveReadToken(dir: string, entry: StoredReadToken, now: number): void {
  write(dir, withReadToken(loadReadTokens(dir), entry, now));
}

/** Forget one token by id, or every token of the scope's treasury when no id is given. Says whether any was held. */
export function forgetReadTokens(dir: string, scope: TokenScope, id?: string): boolean {
  const all = loadReadTokens(dir);
  const left = withoutReadTokens(all, scope, id);
  if (left.length === all.length) return false;
  write(dir, left);
  return true;
}
