import {
  type ChainReaders,
  createHorizon,
  createRpc,
  type NetworkConfig,
  type PasskeyOrigins,
  PoolClient,
  passkeyOriginsWith,
  poolKey,
  type WebSettings,
} from "@motion-carried/core";
import type { TokenStore } from "./tokens.js";

/** What every loader works with: the configured network and pool, the chain readers and the tokens held. */
export interface AppEnv {
  readonly network: NetworkConfig;
  readonly poolUrl: string | undefined;
  /** Made on first use, so a read that needs only Horizon never opens an RPC. Without an RPC address the RPC is absent. */
  readonly readers: ChainReaders;
  readonly passkey: PasskeyOrigins;
  readonly tokens: TokenStore;
  /** Unix seconds. */
  readonly now: () => number;
  /**
   * A client for the configured pool. With `check` (the default) every answer is verified and every
   * executed chunk is checked against the chain, as the command line does; the read tokens saved for
   * the pool are sent unless `tokens` names others. Throws a plain sentence when no pool is configured.
   */
  client(check?: boolean, tokens?: readonly string[]): PoolClient;
}

export interface AppEnvOptions {
  /** The page's own origin, accepted for passkey approvals next to the product's. */
  readonly origin?: string;
  readonly now?: () => number;
  readonly fetch?: typeof fetch;
}

export function makeAppEnv(
  settings: WebSettings,
  tokens: TokenStore,
  options: AppEnvOptions = {},
): AppEnv {
  const { network, poolUrl } = settings;
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));
  let rpc: ChainReaders["rpc"];
  let horizon: ChainReaders["horizon"];
  const readers: ChainReaders = {
    get rpc() {
      if (network.rpcUrl === undefined) return undefined;
      rpc ??= createRpc(network);
      return rpc;
    },
    get horizon() {
      horizon ??= createHorizon(network);
      return horizon;
    },
  };
  const passkey = passkeyOriginsWith(options.origin ? [options.origin] : []);
  return {
    network,
    poolUrl,
    readers,
    passkey,
    tokens,
    now,
    client(check = true, only) {
      if (poolUrl === undefined) {
        throw new Error(
          `This app has no pool configured for the ${network.name}, so proposals, books and events cannot be read here.`,
        );
      }
      const scope = { pool: poolKey(poolUrl), network: network.name };
      return new PoolClient({
        baseUrl: poolUrl,
        passkey,
        ...(options.fetch ? { fetch: options.fetch } : {}),
        readTokens: (treasury) =>
          only ?? tokens.tokensFor(treasury ? { ...scope, treasury } : scope, now()),
        chain: check ? { network, readers } : false,
      });
    },
  };
}
