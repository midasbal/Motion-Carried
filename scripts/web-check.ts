import {
  DEFAULT_ALLOWED_ORIGINS,
  DEFAULT_TESTNET_POOL,
  MAINNET,
  TESTNET,
} from "@motion-carried/core";
import { contentSecurityPolicy, type WebOrigins } from "./web-config.js";

/**
 * Checks of the built web app against its policy. Pure: `check-web.ts` reads the files.
 *
 * Origins that appear in the built scripts without being called by the read pages, each with why.
 */
export const EXPLAINED_ORIGINS: Readonly<Record<string, string>> = {
  "http://www.w3.org": "XML namespace names in React's DOM code, never fetched",
  "http://json-schema.org": "a schema name in a dependency, never fetched",
  "https://react.dev": "the address printed in React's error messages, never fetched",
  "https://stellar.expert": "explorer links shown as text and anchors, never fetched",
  "https://treasury.example": "an example address inside a help sentence of core, never fetched",
  "https://soroban-rpc.testnet.stellar.gateway.fm":
    "the second RPC of the books proof: the test network build calls it (it is in the policy then), and every build carries its address in the indexer's code",
};

/**
 * The two networks' own endpoints and the default pool are in core's tables in every build and are
 * called only when configured, and then they are in the policy. The sites passkey approvals are accepted
 * from are names to compare with, not addresses to call.
 */
const tableOrigins = (): string[] => [
  ...[TESTNET, MAINNET].flatMap((n) =>
    [n.rpcUrl, n.horizonUrl, n.friendbotUrl]
      .filter((u): u is string => u !== undefined)
      .map((u) => new URL(u).origin),
  ),
  new URL(DEFAULT_TESTNET_POOL).origin,
  ...DEFAULT_ALLOWED_ORIGINS,
];

/** Every origin written as an absolute http(s) address in a text. */
export function originsIn(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/https?:\/\/[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*(?::\d+)?/g)) {
    try {
      found.add(new URL(m[0]).origin);
    } catch {
      // not an address after all
    }
  }
  return [...found].sort();
}

/** The `connect-src` of a policy, as the policy writes it. */
export const connectSrc = (csp: string): string | undefined =>
  csp
    .split(";")
    .map((d) => d.trim())
    .find((d) => d.startsWith("connect-src "));

/** The Content-Security-Policy `vercel.json` sends, or undefined when it sends none. */
export function policyOf(vercel: unknown): string | undefined {
  const headers = (vercel as { headers?: { headers?: { key?: string; value?: string }[] }[] })
    .headers;
  for (const group of headers ?? []) {
    for (const h of group.headers ?? []) {
      if (h.key?.toLowerCase() === "content-security-policy") return h.value;
    }
  }
  return undefined;
}

export interface BuiltApp {
  /** The page that loads the app. */
  readonly html: string;
  /** Every script and style file of the build, by name. */
  readonly scripts: Readonly<Record<string, string>>;
  readonly styles: Readonly<Record<string, string>>;
}

/** What is wrong with the policy file or the build, in sentences; empty when all is as it should be. */
export function problemsOf(
  app: BuiltApp,
  vercel: unknown,
  origins: WebOrigins,
  labOff: boolean,
): string[] {
  const out: string[] = [];
  const expected = contentSecurityPolicy(origins);
  const sent = policyOf(vercel);
  if (sent === undefined) {
    out.push("vercel.json sends no Content-Security-Policy.");
  } else if (sent !== expected) {
    out.push(
      `vercel.json's Content-Security-Policy does not match this build's settings.\n  vercel.json: ${connectSrc(sent) ?? "(no connect-src)"}\n  this build:  ${connectSrc(expected)}\nEdit connect-src in vercel.json to the build's list (or change the build settings back), then build again.`,
    );
  }
  const explained = new Set([
    ...Object.keys(EXPLAINED_ORIGINS),
    ...tableOrigins(),
    ...Object.values(origins).filter((o): o is string => o !== undefined),
  ]);
  for (const [name, text] of Object.entries({ ...app.scripts, ...app.styles })) {
    for (const origin of originsIn(text)) {
      if (!explained.has(origin)) {
        out.push(
          `${name} contains the address ${origin}, which the policy does not allow and nothing explains. Remove the call, or list it in connect-src and in web-check.ts with the reason.`,
        );
      }
    }
  }
  if (origins.pool && !Object.values(app.scripts).some((t) => t.includes(origins.pool as string))) {
    out.push(
      `No script of the build contains the pool ${origins.pool}: the build was made with other settings than the ones this check reads.`,
    );
  }
  if (/<script(?![^>]*\bsrc=)/i.test(app.html)) out.push("index.html has an inline script.");
  if (/<style\b|\sstyle=/i.test(app.html)) out.push("index.html has an inline style.");
  if (/\son[a-z]+=/i.test(app.html)) out.push("index.html has an inline event handler.");
  for (const m of app.html.matchAll(/\b(?:src|href)="(https?:\/\/[^"]*)"/gi)) {
    out.push(`index.html loads ${m[1]} from another origin.`);
  }
  if (labOff && Object.values(app.scripts).some((t) => t.includes("/lab/"))) {
    out.push("The build was made with VITE_LAB=off but still contains the lab pages.");
  }
  return out;
}
