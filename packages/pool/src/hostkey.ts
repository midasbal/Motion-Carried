import { createHash, randomBytes } from "node:crypto";
import type { SecretBox } from "./secret-box.js";

/**
 * Webhook receivers that many unrelated people use at once: one host, thousands of private
 * channels, each told apart by its path. A cap or a rate limit per host would lock the second
 * team out, so for these the path is part of the key and each channel is its own receiver.
 */
const SHARED_HOSTS: readonly string[] = [
  "discord.com",
  "discordapp.com",
  "hooks.slack.com",
  "chat.googleapis.com",
  "outlook.office.com",
];
const SHARED_SUFFIXES: readonly string[] = [".webhook.office.com", ".discord.com"];

const isShared = (host: string): boolean =>
  SHARED_HOSTS.includes(host) || SHARED_SUFFIXES.some((s) => host.endsWith(s));

/** Characters of a path's hash kept in a host key. */
const HASH_CHARS = 16;

/** The marks that tell the forms of a host key apart: a plain hash of the path, and a keyed one. */
const PLAIN_MARK = "~";
const KEYED_MARK = "~k";

/**
 * What per-receiver limits are counted against: the host name, or for a shared chat service the
 * host and a hash of the path (the path is the bearer secret of the channel, so it is never kept
 * as text). The hash is keyed with the pool's secret key when there is one, so a copy of the
 * database cannot confirm a guessed path; without a key it is a plain SHA-256. The URL is already
 * checked and normalized when this is called.
 */
export function hostKeyOf(rawUrl: string, box?: SecretBox): string {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return "";
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!isShared(host)) return host;
  return pathKey(host, u.pathname, box);
}

/** Host plus the hash of a path, in the plain or the keyed form. */
export function pathKey(host: string, pathname: string, box?: SecretBox): string {
  return box
    ? `${host}${KEYED_MARK}${box.mac("host-key", pathname).slice(0, HASH_CHARS)}`
    : `${host}${PLAIN_MARK}${createHash("sha256").update(pathname).digest("hex").slice(0, HASH_CHARS)}`;
}

/** True for a key that still holds a path as text (stored before paths were hashed). */
export const isClearHostKey = (key: string): boolean => key.includes("/");

/** True for a plain-hash key, which a pool that has a secret key replaces with a keyed one. */
export const isPlainHostKey = (key: string): boolean => /~[0-9a-f]{16}$/.test(key);

/** A stored URL digest: kept as the client's SHA-256 without a key, as a keyed hash of it with one. */
export const KEYED_DIGEST = "h1:";
export const storedDigestOf = (digest: string, box?: SecretBox): string =>
  box ? `${KEYED_DIGEST}${box.mac("url-digest", digest)}` : digest;

/** Ten random hex characters: the part of a hook's public name that says nothing about its URL. */
export const newFingerprintTag = (): string => randomBytes(5).toString("hex");
