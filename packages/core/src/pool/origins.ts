import type { PasskeyOrigins } from "../accounts/approvals.js";

/**
 * Where the product's web app is served from, and the local dev and preview ports: the sites a
 * passkey approval is accepted from. The pool checks it on the way in, the command line and the
 * web app check it on the way out. The relying party id is the host of the origin (see
 * passkeyContextProblem), so it needs no list of its own.
 */
export const DEFAULT_ALLOWED_ORIGINS: readonly string[] = [
  "https://motion-carried.vercel.app",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:4173",
  "http://127.0.0.1:4173",
];

/** One origin as it appears in a passkey's client data: scheme, host and port, no path, no trailing slash. */
export function normalizeOrigin(text: string): string {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    throw new Error(
      `"${text}" is not a web address. Give an origin such as https://treasury.example.`,
    );
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`"${text}" is not an http or https address.`);
  }
  if (url.origin !== text.trim().replace(/\/+$/, "")) {
    throw new Error(
      `"${text}" is not an origin: give only the scheme, host and port (${url.origin}).`,
    );
  }
  return url.origin;
}

/**
 * The origins a client accepts passkey approvals from: the product's own plus any the person
 * names (a self-hosted copy of the web app). Additive on purpose: a flag never removes a site the
 * pool already accepts.
 */
export function passkeyOriginsWith(extra: readonly string[] = []): PasskeyOrigins {
  return { origins: [...new Set([...DEFAULT_ALLOWED_ORIGINS, ...extra.map(normalizeOrigin)])] };
}

/** The extra origins in an environment value: comma or space separated. */
export function originsFromEnv(value: string | undefined): string[] {
  return (value ?? "").split(/[\s,]+/).filter((x) => x.length > 0);
}
