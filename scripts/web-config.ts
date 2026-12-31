import { MAINNET, webSettings } from "@motion-carried/core";

/** The origins the web app calls, from the same settings the app reads at build time. */
export interface WebOrigins {
  /** Absent when the network has no default pool and none is configured. */
  readonly pool?: string;
  /** Absent when the network has no default Soroban RPC and none is configured. */
  readonly rpc?: string;
  /** The second RPC the books are compared with; absent on the main network. */
  readonly rpc2?: string;
  readonly horizon: string;
  /** The test network's faucet: the creation page funds the key it makes for one creation, and the new treasury, from it. Absent on the main network. */
  readonly friendbot?: string;
}

const originOf = (url: string): string => new URL(url).origin;

export function webOrigins(env: Readonly<Record<string, string | undefined>>): WebOrigins {
  const { network, poolUrl, secondRpcUrl } = webSettings(env);
  return {
    ...(poolUrl ? { pool: originOf(poolUrl) } : {}),
    ...(network.rpcUrl ? { rpc: originOf(network.rpcUrl) } : {}),
    ...(secondRpcUrl ? { rpc2: originOf(secondRpcUrl) } : {}),
    horizon: originOf(network.horizonUrl),
    ...(network.friendbotUrl ? { friendbot: originOf(network.friendbotUrl) } : {}),
  };
}

/**
 * The Content-Security-Policy of the deployed app: scripts, styles, fonts (self-hosted woff2 files)
 * and images only from its own origin, connections only to the pool, the Soroban RPC, the second RPC of the books proof and
 * Horizon (and the main network's Horizon, for the read-only inspect page), on the test network the
 * faucet that funds a creation and a new treasury (the only call that moves test funds), and no framing. The one
 * thing added for the independent check is `'wasm-unsafe-eval'`, which lets the page compile
 * WebAssembly and nothing else: it does not allow `eval`, the Function constructor or inline script.
 * Nothing is inline, and the developer lab is not part of the deployed app. The wallet extension and the pasted results call no address.
 */
export function contentSecurityPolicy(o: WebOrigins): string {
  // The read-only mainnet page reads public Horizon on the main network whatever network the app is built for.
  const mainnetHorizon = originOf(MAINNET.horizonUrl);
  const connect = [
    ...new Set(["'self'", o.pool, o.rpc, o.rpc2, o.horizon, o.friendbot, mainnetHorizon]),
  ].filter((x): x is string => x !== undefined);
  return [
    "default-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "style-src 'self'",
    "font-src 'self'",
    "img-src 'self'",
    `connect-src ${connect.join(" ")}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
  ].join("; ");
}
