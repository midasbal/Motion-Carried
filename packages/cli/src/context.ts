import {
  createHorizon,
  createRpc,
  type NetworkConfig,
  networkByName,
  PoolClient,
  TESTNET_CONTRACTS,
} from "@motion-carried/core";
import type { Horizon, rpc } from "@stellar/stellar-sdk";
import { UsageError } from "./args.js";
import type { Io } from "./io.js";

/** The pool the product runs on testnet; used when --pool is not given. Mainnet has no default. */
export const DEFAULT_TESTNET_POOL = "https://motion-carried-production.up.railway.app";

export interface GlobalOptions {
  readonly network?: string;
  readonly pool?: string;
  readonly json?: boolean;
  readonly offline?: boolean;
}

export const GLOBAL_OPTIONS = {
  network: {
    type: "string",
    value: "testnet|mainnet",
    help: "network to read (default testnet); signing is testnet only",
  },
  pool: {
    type: "string",
    value: "URL",
    help: "signature pool (default: CARRIED_POOL, else the hosted testnet pool)",
  },
  json: { type: "boolean", help: "print one JSON object instead of text, for scripts" },
  help: { type: "boolean", short: "h", help: "show help for this command" },
} as const;

/** What a command works with. Network handles are made on first use, so offline commands never open one. */
export interface Ctx {
  readonly io: Io;
  readonly network: NetworkConfig;
  readonly json: boolean;
  readonly offline: boolean;
  readonly poolUrl: () => string;
  readonly now: () => number;
  readonly rpc: () => rpc.Server;
  readonly horizon: () => Horizon.Server;
  /** A verifying client. With `check` the executed chunks it is told about are confirmed on the chain. */
  readonly client: (check?: boolean) => PoolClient;
}

export const NATIVE_UNITS = {
  [TESTNET_CONTRACTS.nativeAsset]: { symbol: "XLM", decimals: 7 },
} as const;

export function makeContext(
  g: GlobalOptions,
  io: Io,
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<Pick<Ctx, "now" | "client" | "rpc" | "horizon">> = {},
): Ctx {
  let network: NetworkConfig;
  try {
    network = networkByName(g.network ?? "testnet");
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e));
  }
  let r: rpc.Server | undefined;
  let h: Horizon.Server | undefined;
  let announced = false;
  const poolUrl = (): string => {
    const url =
      g.pool ?? env.CARRIED_POOL ?? (network.name === "testnet" ? DEFAULT_TESTNET_POOL : undefined);
    if (!url)
      throw new UsageError("Give the pool with --pool URL (there is no default pool for mainnet).");
    return url;
  };
  const ctx: Ctx = {
    io,
    network,
    json: g.json === true,
    offline: g.offline === true,
    poolUrl,
    now: overrides.now ?? (() => Math.floor(Date.now() / 1000)),
    rpc: overrides.rpc ?? (() => (r ??= createRpc(network))),
    horizon: overrides.horizon ?? (() => (h ??= createHorizon(network))),
    client:
      overrides.client ??
      ((check = true) => {
        const url = poolUrl();
        // Every command that talks to a pool says which one, once, on the error stream.
        if (!announced) {
          announced = true;
          io.err(`Pool: ${url} (${network.name})\n`);
        }
        return new PoolClient({
          baseUrl: url,
          ...(check
            ? { chain: { network, readers: { rpc: ctx.rpc(), horizon: ctx.horizon() } } }
            : { chain: false }),
        });
      }),
  };
  return ctx;
}
