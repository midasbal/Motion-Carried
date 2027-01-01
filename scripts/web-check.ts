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
  "http://localhost:8787":
    "the address a pool started on the same machine answers on, written as text in the docs, never fetched",
  "http://127.0.0.1:8787":
    "the same local pool address inside a command shown in the docs, never fetched",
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

/** The `script-src` the site is served with: scripts of its own origin, and WebAssembly compiled, nothing else. */
export const SCRIPT_SRC = "script-src 'self' 'wasm-unsafe-eval'";

/** A directive of a policy, as the policy writes it. */
const directive = (csp: string, name: string): string | undefined =>
  csp
    .split(";")
    .map((d) => d.trim())
    .find((d) => d === name || d.startsWith(`${name} `));

/**
 * Code a script of the build runs from a string: `eval(`, `new Function(` and `Function(` that are
 * not a method or part of a longer name (`invokeHostFunction(` and `x.eval(` are not). The policy
 * does not allow them, so one of the build's own would fail on the page; the libraries the build
 * bundles contain none, and this finds the day one starts to.
 */
const DYNAMIC_CODE = /(?<![\w$.])(?:eval|Function)\s*\(|\bnew\s+Function\s*\(/g;

export interface BuiltApp {
  /** The page that loads the app. */
  readonly html: string;
  /** Every script and style file of the build, by name. */
  readonly scripts: Readonly<Record<string, string>>;
  readonly styles: Readonly<Record<string, string>>;
  /** Every WebAssembly file of the build, by name, with its sha256. */
  readonly wasm: Readonly<Record<string, string>>;
}

/** What is wrong with the policy file or the build, in sentences; empty when all is as it should be. */
export function problemsOf(
  app: BuiltApp,
  vercel: unknown,
  origins: WebOrigins,
  labOff: boolean,
  /** The sha256 of the independent checker file, as contracts/artifacts/digest_check.toolchain.json records it. */
  recordedWasmSha256: string,
): string[] {
  const out: string[] = [];
  const expected = contentSecurityPolicy(origins);
  const sent = policyOf(vercel);
  for (const [who, csp] of [
    ["the policy this build is checked against", expected],
    ["vercel.json", sent],
  ] as const) {
    if (csp !== undefined && directive(csp, "script-src") !== SCRIPT_SRC) {
      out.push(
        `${who} has ${directive(csp, "script-src") ?? "no script-src"}, not ${SCRIPT_SRC}: the page may compile WebAssembly and nothing more.`,
      );
    }
  }
  const names = Object.keys(app.wasm);
  if (names.length !== 1) {
    out.push(
      `The build must contain exactly the independent checker WebAssembly file, and has ${names.length === 0 ? "none" : `${names.length}: ${names.join(", ")}`}.`,
    );
  }
  for (const [name, hash] of Object.entries(app.wasm)) {
    if (hash !== recordedWasmSha256) {
      out.push(
        `${name} has sha256 ${hash}, not the ${recordedWasmSha256} that contracts/artifacts/digest_check.toolchain.json records. The page checks the file against the record before it runs it, so this build would refuse its own checker.`,
      );
    }
  }
  for (const [name, text] of Object.entries(app.scripts)) {
    const found = [
      ...new Set([...text.matchAll(DYNAMIC_CODE)].map((m) => m[0].replace(/\s+/g, " "))),
    ];
    if (found.length > 0) {
      out.push(
        `${name} runs code from a string (${found.join(", ")}), which the Content-Security-Policy does not allow.`,
      );
    }
  }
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
    out.push("The build was made without VITE_LAB=on but still contains the lab pages.");
  }
  return out;
}

/**
 * A build made on Vercel (its build sets VERCEL=1) is the hosted site, and the hosted site accepts
 * passkeys from the product's own sites only: a `VITE_PASSKEY_ORIGINS` entry there would be one more
 * site that can ask the hosted app's signers for an approval. A self-hosted build may list its own.
 */
export function hostedBuildProblems(env: Readonly<Record<string, string | undefined>>): string[] {
  if (env.VERCEL !== "1") return [];
  const extra = (env.VITE_PASSKEY_ORIGINS ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x.length > 0);
  return extra.length === 0
    ? []
    : [
        "VITE_PASSKEY_ORIGINS is set in a build made on Vercel: the hosted site accepts passkeys from the product's own sites only, so remove it from the project's environment (a self-hosted build may list its own site).",
      ];
}
