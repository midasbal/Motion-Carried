import {
  createHorizon,
  createRpc,
  type NetworkConfig,
  networkByName,
  originsFromEnv,
  type PasskeyOrigins,
  PoolClient,
  passkeyOriginsWith,
  TESTNET_CONTRACTS,
} from "@motion-carried/core";
import type { Horizon, rpc } from "@stellar/stellar-sdk";
import { UsageError } from "./args.js";
import { stateDirectory } from "./files.js";
import type { Io } from "./io.js";
import { poolKey, readTokensFor } from "./read-tokens.js";

/** The pool the product runs on testnet; used when --pool is not given. Mainnet has no default. */
export const DEFAULT_TESTNET_POOL = "https://motion-carried-production.up.railway.app";

export interface GlobalOptions {
  readonly network?: string;
  readonly pool?: string;
  readonly json?: boolean;
  readonly offline?: boolean;
  /** Extra origins passkey approvals are accepted from (a self-hosted web app), on top of the product's own. */
  readonly passkeyOrigins?: readonly string[];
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
  "passkey-origin": {
    type: "list",
    value: "URL",
    help: "a site passkey approvals are also accepted from, for a self-hosted web app (repeatable; also MOTION_CARRIED_PASSKEY_ORIGINS, comma separated). The product's own sites are always accepted",
  },
  json: { type: "boolean", help: "print one JSON object instead of text, for scripts" },
  offline: {
    type: "boolean",
    help: "do not touch the network: commands that read a chain or a pool refuse, verify, inspect, sign, key, payee and treasury list work",
  },
  help: { type: "boolean", short: "h", help: "show help for this command" },
} as const;

/** What a command works with. Network handles are made on first use, so offline commands never open one. */
export interface Ctx {
  readonly io: Io;
  readonly network: NetworkConfig;
  readonly json: boolean;
  readonly offline: boolean;
  /** The sites a passkey approval may have been made on; every read of a proposal checks it. */
  readonly passkey: PasskeyOrigins;
  readonly poolUrl: () => string;
  /** Where this machine keeps what it remembers between runs (sent notes, read tokens). */
  readonly stateDir: string;
  readonly now: () => number;
  /** Wait this many milliseconds, between two looks at the chain. */
  readonly pause: (ms: number) => Promise<void>;
  readonly rpc: () => rpc.Server;
  readonly horizon: () => Horizon.Server;
  /**
   * A verifying client. With `check` the executed chunks it is told about are confirmed on the
   * chain. It sends the read tokens this machine holds for the pool, or only `tokens` when given.
   */
  readonly client: (check?: boolean, tokens?: readonly string[]) => PoolClient;
}

export const NATIVE_UNITS = {
  [TESTNET_CONTRACTS.nativeAsset]: { symbol: "XLM", decimals: 7 },
} as const;

export function makeContext(
  g: GlobalOptions,
  io: Io,
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<Pick<Ctx, "now" | "pause" | "client" | "rpc" | "horizon">> = {},
): Ctx {
  let network: NetworkConfig;
  try {
    network = networkByName(g.network ?? "testnet");
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e));
  }
  let passkey: PasskeyOrigins;
  try {
    passkey = passkeyOriginsWith([
      ...originsFromEnv(env.MOTION_CARRIED_PASSKEY_ORIGINS),
      ...(g.passkeyOrigins ?? []),
    ]);
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e));
  }
  let r: rpc.Server | undefined;
  let h: Horizon.Server | undefined;
  let announced = false;
  let warnedTokens = false;
  const stateDir = stateDirectory(env);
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
    passkey,
    poolUrl,
    stateDir,
    now: overrides.now ?? (() => Math.floor(Date.now() / 1000)),
    pause: overrides.pause ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
    rpc: overrides.rpc ?? (() => (r ??= createRpc(network))),
    horizon: overrides.horizon ?? (() => (h ??= createHorizon(network))),
    client:
      overrides.client ??
      ((check = true, tokens) => {
        const url = poolUrl();
        // Every command that talks to a pool says which one, once, on the error stream.
        if (!announced) {
          announced = true;
          io.err(`Pool: ${url} (${network.name})\n`);
        }
        return new PoolClient({
          baseUrl: url,
          passkey,
          readTokens: (treasury) => {
            if (tokens) return tokens;
            try {
              const scope = { pool: poolKey(url), network: network.name };
              return readTokensFor(
                stateDir,
                treasury ? { ...scope, treasury } : scope,
                ctx.now(),
              ).map((t) => t.token);
            } catch (e) {
              // A damaged file must not look like a pool that cannot be reached: say so, once, and send none.
              if (!warnedTokens) {
                warnedTokens = true;
                io.err(`${e instanceof Error ? e.message : String(e)}\n`);
              }
              return [];
            }
          },
          ...(check
            ? { chain: { network, readers: { rpc: ctx.rpc(), horizon: ctx.horizon() } } }
            : { chain: false }),
        });
      }),
  };
  return ctx;
}
