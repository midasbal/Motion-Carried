import { sha256 } from "../accounts/digest.js";
import { toHex, utf8 } from "../bytes.js";

/**
 * What a receiver of a json webhook runs to know a delivery came from its pool and was not
 * changed. It mirrors how the pool signs: `x-mc-signature` is `v1=` and the hex HMAC-SHA256, keyed
 * with the secret shown once at registration (as text), of `<x-mc-timestamp>.<exact body>`. It is
 * plain code with no Node modules, so it runs in a browser, an edge function or a Node server.
 *
 * Pass the body exactly as received (before any JSON parsing). A timestamp outside the tolerance
 * is refused, so a delivery someone recorded cannot be played back much later; a receiver that
 * also wants "never twice" keeps the `x-mc-event-id` values it has seen.
 */

const BLOCK = 64;

/** HMAC-SHA256 on top of a plain SHA-256, so no platform crypto is needed. */
function hmacSha256(key: Uint8Array, message: Uint8Array): Uint8Array {
  const k = new Uint8Array(BLOCK);
  k.set(key.length > BLOCK ? sha256(key) : key);
  const inner = new Uint8Array(BLOCK + message.length);
  const outer = new Uint8Array(BLOCK + 32);
  for (let i = 0; i < BLOCK; i++) {
    inner[i] = (k[i] as number) ^ 0x36;
    outer[i] = (k[i] as number) ^ 0x5c;
  }
  inner.set(message, BLOCK);
  outer.set(sha256(inner), BLOCK);
  return sha256(outer);
}

/** The signature header a pool sends for this secret, timestamp and body. */
export const signWebhookBody = (secret: string, timestamp: number, body: string): string =>
  `v1=${toHex(hmacSha256(utf8(secret), utf8(`${timestamp}.${body}`)))}`;

/** Compare two strings in time that depends only on their length. */
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

type HeaderBag =
  | { get(name: string): string | null }
  | Readonly<Record<string, string | readonly string[] | undefined>>;

const headerOf = (headers: HeaderBag, name: string): string | undefined => {
  if (typeof (headers as { get?: unknown }).get === "function") {
    return (headers as { get(n: string): string | null }).get(name) ?? undefined;
  }
  const bag = headers as Readonly<Record<string, string | readonly string[] | undefined>>;
  for (const [k, v] of Object.entries(bag)) {
    if (k.toLowerCase() === name) return Array.isArray(v) ? (v[0] as string) : (v as string);
  }
  return undefined;
};

export interface VerifyWebhookInput {
  /** The signing secret from registration. */
  readonly secret: string;
  /** The request body exactly as received. */
  readonly body: string;
  /** The request headers (a `Headers`, or a plain object such as Node's `req.headers`). */
  readonly headers?: HeaderBag;
  /** Or the two header values themselves. */
  readonly signature?: string;
  readonly timestamp?: string | number;
  /** How far the timestamp may be from `now`, in seconds. Default 300. */
  readonly toleranceSeconds?: number;
  /** Unix seconds; default the current time. */
  readonly now?: number;
}

export type WebhookVerification =
  | { readonly ok: true; readonly timestamp: number }
  | { readonly ok: false; readonly reason: string };

/** Check one delivery. Never throws on bad input; the reason says what is wrong, in plain words. */
export function verifyWebhookSignature(input: VerifyWebhookInput): WebhookVerification {
  const signature =
    input.signature ?? (input.headers ? headerOf(input.headers, "x-mc-signature") : undefined);
  const rawTime =
    input.timestamp ?? (input.headers ? headerOf(input.headers, "x-mc-timestamp") : undefined);
  if (input.secret === "") return { ok: false, reason: "No signing secret was given." };
  if (!signature) return { ok: false, reason: "The delivery has no signature." };
  if (rawTime === undefined || rawTime === "") {
    return { ok: false, reason: "The delivery has no timestamp." };
  }
  const timestamp = typeof rawTime === "number" ? rawTime : Number(rawTime);
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
    return { ok: false, reason: "The timestamp is not a whole number of seconds." };
  }
  const tolerance = input.toleranceSeconds ?? 300;
  const now = input.now ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > tolerance) {
    return {
      ok: false,
      reason: `The timestamp is more than ${tolerance} seconds away from now, so the delivery is refused (it may be a replay).`,
    };
  }
  if (!sameText(signature, signWebhookBody(input.secret, timestamp, input.body))) {
    return { ok: false, reason: "The signature does not match this body and secret." };
  }
  return { ok: true, timestamp };
}
