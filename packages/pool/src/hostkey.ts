import { randomBytes } from "node:crypto";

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

/**
 * What per-receiver limits are counted against: the host name, or host and path for a shared chat
 * service. The URL is already checked and normalized when this is called.
 */
export function hostKeyOf(rawUrl: string): string {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return "";
  }
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  return isShared(host) ? `${host}${u.pathname}` : host;
}

/** Ten random hex characters: the part of a hook's public name that says nothing about its URL. */
export const newFingerprintTag = (): string => randomBytes(5).toString("hex");
