import { Resolver } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { isIP } from "node:net";
import { replaceControls, webhookUrlDigest } from "@motion-carried/core";

/**
 * Everything the pool does to reach a webhook goes through here, because a webhook URL is chosen by
 * whoever registers it and the pool sits next to a private network (a database, other services,
 * cloud metadata). The rules:
 * - the URL is https on port 443, has no user name, and names a host (never an IP address in any
 *   notation, which also closes decimal, octal and hex forms);
 * - the name is resolved once per delivery, under a deadline of its own (the system resolver has
 *   none), every answer must be a public address, and the connection is made to one of those very
 *   addresses (the name is not resolved a second time, so a DNS answer cannot change between the
 *   check and the connection); up to three are tried in order;
 * - the check runs again on every delivery, not only at registration;
 * - no redirect is followed, the response body is read for at most a kilobyte, and the whole
 *   attempt (resolve, connect, send, read) has a deadline.
 * What this does not do: it does not stop a registered URL from receiving the pool's posts. Limits
 * on how often one receiver is sent to, and how many hooks may point at it, live in deliver.ts and
 * routes/webhooks.ts.
 * A test-only switch allows plain http to the loopback address and nothing else.
 */

export class WebhookRefused extends Error {
  /** True when asking again later could succeed (a name that did not resolve just now). */
  readonly retryable: boolean;
  constructor(message: string, retryable = false) {
    super(message);
    this.name = "WebhookRefused";
    this.retryable = retryable;
  }
}

export const MAX_URL_LENGTH = 512;
const BLOCKED_SUFFIXES = [
  ".local",
  ".localhost",
  ".internal",
  ".lan",
  ".home",
  ".home.arpa",
  ".corp",
  ".intranet",
  ".private",
];

// ---------------------------------------------------------------- addresses

const v4 = (s: string): number[] | undefined => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return undefined;
  const parts = m.slice(1).map(Number);
  return parts.some((n) => n > 255) ? undefined : parts;
};

/** Why an IPv4 address is not a public one, or undefined when it is public. */
function refuseV4(a: readonly number[]): string | undefined {
  const [p, q, r] = a as [number, number, number, number];
  if (p === 0) return "the unspecified or 'this network' range";
  if (p === 10) return "a private address";
  if (p === 100 && q >= 64 && q <= 127) return "the carrier-grade NAT range";
  if (p === 127) return "a loopback address";
  if (p === 169 && q === 254) return "a link-local address (cloud metadata lives here)";
  if (p === 172 && q >= 16 && q <= 31) return "a private address";
  if (p === 192 && q === 0 && r === 0) return "a reserved address";
  if (p === 192 && q === 0 && r === 2) return "a documentation address";
  if (p === 192 && q === 88 && r === 99) return "a reserved address";
  if (p === 192 && q === 168) return "a private address";
  if (p === 198 && (q === 18 || q === 19)) return "a benchmarking address";
  if (p === 198 && q === 51 && r === 100) return "a documentation address";
  if (p === 203 && q === 0 && r === 113) return "a documentation address";
  if (p >= 224 && p <= 239) return "a multicast address";
  if (p >= 240) return "a reserved address";
  return undefined;
}

/** Eight 16-bit groups of an IPv6 address, or undefined when it is not one. */
function parseV6(input: string): number[] | undefined {
  if (input.includes("%") || !input.includes(":")) return undefined;
  let s = input.toLowerCase();
  const tail = /(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(s);
  if (tail?.[1]) {
    const q = v4(tail[1]);
    if (!q) return undefined;
    const [a, b, c, d] = q as [number, number, number, number];
    s = `${s.slice(0, -tail[1].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return undefined;
  const side = (x: string): string[] => (x === "" ? [] : x.split(":"));
  const head = side(halves[0] ?? "");
  const rest = halves.length === 2 ? side(halves[1] ?? "") : [];
  if (halves.length === 1 && head.length !== 8) return undefined;
  if (halves.length === 2 && head.length + rest.length > 7) return undefined;
  const fill =
    halves.length === 2 ? new Array<string>(8 - head.length - rest.length).fill("0") : [];
  const groups = [...head, ...fill, ...rest];
  if (groups.length !== 8) return undefined;
  const out: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return undefined;
    out.push(Number.parseInt(g, 16));
  }
  return out;
}

/** Why an IPv6 address is not a public one, or undefined when it is public. */
function refuseV6(g: readonly number[]): string | undefined {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const zero5 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  const embedded = [g6 >> 8, g6 & 255, g7 >> 8, g7 & 255];
  if (zero5 && g5 === 0 && g6 === 0 && g7 === 0) return "the unspecified address";
  if (zero5 && g5 === 0 && g6 === 0 && g7 === 1) return "a loopback address";
  if (zero5 && g5 === 0xffff) {
    return refuseV4(embedded)
      ? `an IPv4-mapped form of ${refuseV4(embedded)}`
      : "an IPv4-mapped address";
  }
  if (zero5 && g5 === 0) return "an IPv4-compatible address";
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return refuseV4(embedded) ? `a NAT64 form of ${refuseV4(embedded)}` : "a NAT64 address";
  }
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 1) return "a local-use NAT64 address";
  if (g0 === 0x100 && g1 === 0 && g2 === 0 && g3 === 0) return "a discard-only address";
  if (g0 === 0x2001 && g1 === 0) return "a Teredo address";
  if (g0 === 0x2001 && g1 === 0xdb8) return "a documentation address";
  if (g0 === 0x2001 && g1 < 0x200) return "a reserved address";
  if (g0 === 0x2002) return "a 6to4 address";
  if ((g0 & 0xfe00) === 0xfc00)
    return "a unique-local address (private network, includes Railway's)";
  if ((g0 & 0xffc0) === 0xfe80) return "a link-local address";
  if ((g0 & 0xffc0) === 0xfec0) return "a site-local address";
  if ((g0 & 0xff00) === 0xff00) return "a multicast address";
  if ((g0 & 0xe000) !== 0x2000) return "not a global unicast address";
  if (g0 === 0x3fff) return "a documentation address";
  return undefined;
}

/**
 * Why this address may not be connected to, or undefined when it is a public one. Accepts a
 * literal in any form the system resolver can return.
 */
export function refuseAddress(address: string): string | undefined {
  const four = v4(address);
  if (four) return refuseV4(four);
  const six = parseV6(address);
  if (six) return refuseV6(six);
  return "not an address this pool understands";
}

// ---------------------------------------------------------------- URLs

export interface UrlRules {
  /** Test only: plain http to the loopback address is allowed. */
  readonly allowLoopback?: boolean;
}

/**
 * A host written only as numbers: decimal, octal or 0x hex parts, joined by dots. Letters that
 * happen to be hex digits are not enough (dead.cafe is a real name), so every part must be a plain
 * number or start with 0x.
 */
const NUMERIC_HOST = /^(?:0x[0-9a-f]*|\d+)(?:\.(?:0x[0-9a-f]*|\d+))*$/i;

const isLoopbackHost = (host: string): boolean =>
  host === "localhost" || host === "127.0.0.1" || host === "[::1]";

/** The URL, parsed, or a WebhookRefused with a message a person can act on. */
export function parseWebhookUrl(raw: string, rules: UrlRules = {}): URL {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_URL_LENGTH) {
    throw new WebhookRefused(`The URL must be 1 to ${MAX_URL_LENGTH} characters.`);
  }
  if (replaceControls(raw, "\u0000") !== raw || raw.includes(" "))
    throw new WebhookRefused("The URL contains spaces or control characters.");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new WebhookRefused("That is not a URL.");
  }
  const loopbackOk = rules.allowLoopback === true && isLoopbackHost(url.hostname);
  if (loopbackOk) {
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new WebhookRefused("Only http or https URLs are accepted.");
    }
    return url;
  }
  if (url.protocol !== "https:") throw new WebhookRefused("The URL must start with https://.");
  if (url.username !== "" || url.password !== "") {
    throw new WebhookRefused("The URL must not contain a user name or password.");
  }
  if (url.port !== "" && url.port !== "443") throw new WebhookRefused("The URL must use port 443.");
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  // WHATWG parsing turns 2130706433, 0x7f.1 and 0177.0.0.1 into 127.0.0.1, and bracketed hosts are
  // IPv6; refuse every literal, and also the raw text of a numeric-looking host.
  const authority =
    /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]*@)?(\[[^\]]*\]|[^:/?#]*)/i.exec(raw)?.[1] ?? "";
  if (
    host.startsWith("[") ||
    isIP(host) !== 0 ||
    v4(host) !== undefined ||
    NUMERIC_HOST.test(authority) ||
    authority.startsWith("[")
  ) {
    throw new WebhookRefused("Use a host name, not an IP address.");
  }
  if (
    !host.includes(".") ||
    host === "localhost" ||
    BLOCKED_SUFFIXES.some((x) => host.endsWith(x))
  ) {
    throw new WebhookRefused("That host name is local to a private network.");
  }
  if (!/^[a-z0-9.-]+$/.test(host))
    throw new WebhookRefused("The host name has unusual characters.");
  return url;
}

export const urlDigest = (url: string): string => webhookUrlDigest(url);
/**
 * The public name of a hook: its host and a random tag chosen when the hook is first stored. The
 * tag is not derived from the URL, so nobody can test a guessed URL against it.
 */
export const fingerprintOf = (url: URL, tag: string): string => `${url.hostname}/${tag}`;

// ---------------------------------------------------------------- reaching the host

export interface OutgoingRequest {
  readonly url: URL;
  /** The vetted address to connect to. The name is never resolved again. */
  readonly address: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly timeoutMs: number;
}

export interface IoResponse {
  readonly status: number;
  /** Seconds the receiver asked to wait, when it said. */
  readonly retryAfter?: number;
}

export interface WebhookIo {
  resolve(host: string): Promise<readonly string[]>;
  send(req: OutgoingRequest): Promise<IoResponse>;
}

/** Bytes of a response body that are read before the connection is dropped. */
export const RESPONSE_READ_CAP = 1024;

/**
 * Name lookups run in c-ares (the resolver of `node:dns/promises`), never in getaddrinfo: that one
 * runs on the four threads libuv shares with the file system and the crypto of this process, and a
 * lookup that hangs keeps its thread for as long as the system resolver likes, deadline or not. A
 * registrant who points hooks at names that never answer could otherwise starve the whole pool.
 */
const resolver = new Resolver({ timeout: 2000, tries: 2 });

/** How many names are being resolved at once, and how many more may wait; past that a delivery is put off. */
export const MAX_LOOKUPS_IN_FLIGHT = 8;
export const MAX_LOOKUPS_WAITING = 64;

/** A counter that lets at most `limit` jobs run at once and `waiting` more queue; the rest are refused at once. */
export function gate(limit: number, waiting: number) {
  let running = 0;
  const queue: Array<() => void> = [];
  return async function run<T>(job: () => Promise<T>): Promise<T> {
    if (running >= limit) {
      if (queue.length >= waiting)
        throw new WebhookRefused("Too many names are being resolved.", true);
      await new Promise<void>((resolve) => queue.push(resolve));
    } else {
      running += 1;
    }
    try {
      return await job();
    } finally {
      const next = queue.shift();
      if (next) next();
      else running -= 1;
    }
  };
}

const lookups = gate(MAX_LOOKUPS_IN_FLIGHT, MAX_LOOKUPS_WAITING);

export const realIo: WebhookIo = {
  resolve(host) {
    return lookups(async () => {
      const [v4s, v6s] = await Promise.allSettled([
        resolver.resolve4(host),
        resolver.resolve6(host),
      ]);
      const answers = [
        ...(v4s.status === "fulfilled" ? v4s.value : []),
        ...(v6s.status === "fulfilled" ? v6s.value : []),
      ];
      if (answers.length === 0) {
        throw v4s.status === "rejected" ? v4s.reason : new Error("the name does not resolve");
      }
      return answers;
    });
  },
  send(r) {
    return new Promise<IoResponse>((resolve, reject) => {
      const secure = r.url.protocol === "https:";
      const family = isIP(r.address);
      // The only lookup the socket ever does answers with the address that was checked.
      const lookup = (_h: string, o: unknown, cb: (...a: unknown[]) => void): void => {
        if ((o as { all?: boolean } | undefined)?.all) cb(null, [{ address: r.address, family }]);
        else cb(null, r.address, family);
      };
      const req = (secure ? httpsRequest : httpRequest)(
        {
          protocol: r.url.protocol,
          hostname: r.url.hostname,
          port: r.url.port === "" ? (secure ? 443 : 80) : Number(r.url.port),
          path: `${r.url.pathname}${r.url.search}`,
          method: "POST",
          headers: { ...r.headers, "content-length": String(Buffer.byteLength(r.body)) },
          lookup,
          agent: false,
        } as unknown as RequestOptions,
        (res) => {
          let read = 0;
          res.on("data", (chunk: Buffer) => {
            read += chunk.length;
            if (read >= RESPONSE_READ_CAP) res.destroy();
          });
          const after = Number(res.headers["retry-after"]);
          const done = (): void => {
            clearTimeout(timer);
            resolve({
              status: res.statusCode ?? 0,
              ...(Number.isFinite(after) && after >= 0 ? { retryAfter: after } : {}),
            });
          };
          res.on("end", done);
          res.on("close", done);
          res.on("error", done);
        },
      );
      const timer = setTimeout(() => req.destroy(new Error("timeout")), r.timeoutMs);
      req.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      req.end(r.body);
    });
  },
};

/** How long a name may take to resolve before the delivery is put off. */
export const DNS_DEADLINE_MS = 3000;
/** The most addresses of one name that a delivery will try. */
export const MAX_ADDRESSES = 3;

/** Resolve, but give up after `ms`: the system resolver has no deadline of its own. */
async function resolveWithin(io: WebhookIo, host: string, ms: number): Promise<readonly string[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("dns deadline")), ms);
  });
  try {
    return await Promise.race([io.resolve(host), late]);
  } finally {
    clearTimeout(timer);
  }
}

export interface VetRules extends UrlRules {
  /** Deadline for name resolution in milliseconds (default DNS_DEADLINE_MS). */
  readonly dnsDeadlineMs?: number;
}

/**
 * Resolve the host, require every answer to be public (or loopback in the test mode), and return
 * the addresses to try, in the order the resolver gave them, at most MAX_ADDRESSES. Throws
 * WebhookRefused.
 */
export async function vetHostAll(
  url: URL,
  io: WebhookIo,
  rules: VetRules = {},
): Promise<readonly string[]> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) !== 0) {
    // Only reachable in the loopback test mode, where parseWebhookUrl lets a loopback literal through.
    if (rules.allowLoopback === true && refuseAddress(host)?.includes("loopback")) return [host];
    throw new WebhookRefused("Use a host name, not an IP address.");
  }
  let answers: readonly string[];
  try {
    answers = await resolveWithin(io, host, rules.dnsDeadlineMs ?? DNS_DEADLINE_MS);
  } catch (e) {
    const slow = e instanceof Error && e.message === "dns deadline";
    throw new WebhookRefused(
      slow ? "The host name did not resolve in time." : "The host name does not resolve.",
      true,
    );
  }
  if (answers.length === 0) throw new WebhookRefused("The host name does not resolve.", true);
  for (const a of answers) {
    const why = refuseAddress(a);
    const loopbackOk = rules.allowLoopback === true && why?.includes("loopback") === true;
    if (why !== undefined && !loopbackOk) {
      throw new WebhookRefused(`The host name points at ${why}, which is not allowed.`);
    }
  }
  return answers.slice(0, MAX_ADDRESSES);
}

/** The first vetted address (registration only needs to know that the name is acceptable). */
export async function vetHost(url: URL, io: WebhookIo, rules: VetRules = {}): Promise<string> {
  return (await vetHostAll(url, io, rules))[0] as string;
}
