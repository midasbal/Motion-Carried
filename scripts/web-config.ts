import { webSettings } from "@motion-carried/core";

/** The origins the web app calls, from the same settings the app reads at build time. */
export interface WebOrigins {
  /** Absent when the network has no default pool and none is configured. */
  readonly pool?: string;
  /** Absent when the network has no default Soroban RPC and none is configured. */
  readonly rpc?: string;
  readonly horizon: string;
}

const originOf = (url: string): string => new URL(url).origin;

export function webOrigins(env: Readonly<Record<string, string | undefined>>): WebOrigins {
  const { network, poolUrl } = webSettings(env);
  return {
    ...(poolUrl ? { pool: originOf(poolUrl) } : {}),
    ...(network.rpcUrl ? { rpc: originOf(network.rpcUrl) } : {}),
    horizon: originOf(network.horizonUrl),
  };
}

/**
 * The Content-Security-Policy of the deployed app: scripts, styles and images only from its own
 * origin, connections only to the pool, the Soroban RPC and Horizon, and no framing. Nothing is
 * inline, and nothing funds an account (the developer lab is not part of the deployed app).
 */
export function contentSecurityPolicy(o: WebOrigins): string {
  const connect = [...new Set(["'self'", o.pool, o.rpc, o.horizon])].filter(
    (x): x is string => x !== undefined,
  );
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self'",
    `connect-src ${connect.join(" ")}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
  ].join("; ");
}
