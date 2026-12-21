import { type NetworkConfig, networkByName } from "./network.js";

/** The pool the deployed web app and the command line use on the test network when none is named. */
export const DEFAULT_TESTNET_POOL = "https://motion-carried-production.up.railway.app";

/**
 * The second Soroban RPC the books of the test network are compared with, next to the first. It
 * answers browser requests from other origins, so the web app calls it too (see the policy).
 */
export const DEFAULT_TESTNET_SECOND_RPC = "https://soroban-rpc.testnet.stellar.gateway.fm";

/** What the web app is built to talk to. */
export interface WebSettings {
  /** The network, with the Soroban RPC and Horizon the build names in place of the public ones. */
  readonly network: NetworkConfig;
  /** The pool to ask. The test network has a default; the main network has none, so books and proposals say so. */
  readonly poolUrl?: string;
  /** The RPC the books are compared with. The main network has none, and the same node as the first RPC proves nothing, so it is left out then. */
  readonly secondRpcUrl?: string;
}

type Env = Readonly<Record<string, string | undefined>>;

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** An address the app will call: https, or http only for the machine itself (a local pool while developing). Nothing else is called. */
function endpoint(name: string, value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} is not a web address: "${value}".`);
  }
  const secure = url.protocol === "https:";
  if (!secure && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) {
    throw new Error(`${name} must be an https address (http only for localhost): "${value}".`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error(`${name} must not carry a user name or password.`);
  }
  return value.replace(/\/+$/, "");
}

const given = (env: Env, name: string): string | undefined => {
  const value = env[name]?.trim();
  return value === undefined || value === "" ? undefined : endpoint(name, value);
};

/**
 * The web app's settings from its build environment (`VITE_NETWORK`, `VITE_POOL_URL`,
 * `VITE_RPC_URL`, `VITE_HORIZON_URL`; each optional). The deployed app and the build check
 * that compares its Content-Security-Policy with the build both read them here, so they cannot
 * disagree about which origins the app calls. An address that is not https (or localhost) is refused.
 */
export function webSettings(env: Env): WebSettings {
  const base = networkByName(env.VITE_NETWORK?.trim() || "testnet");
  const rpcUrl = given(env, "VITE_RPC_URL") ?? base.rpcUrl;
  const horizonUrl = given(env, "VITE_HORIZON_URL") ?? base.horizonUrl;
  const poolUrl =
    given(env, "VITE_POOL_URL") ?? (base.name === "testnet" ? DEFAULT_TESTNET_POOL : undefined);
  const secondRpcUrl = base.name === "testnet" ? DEFAULT_TESTNET_SECOND_RPC : undefined;
  return {
    network: { ...base, ...(rpcUrl ? { rpcUrl } : {}), horizonUrl },
    ...(poolUrl ? { poolUrl } : {}),
    ...(secondRpcUrl && secondRpcUrl !== rpcUrl ? { secondRpcUrl } : {}),
  };
}
