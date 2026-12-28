import {
  DEFAULT_TESTNET_SECOND_RPC,
  fetchContractWasmHash,
  type JsonGet,
  type JsonRpc,
  jsonGet,
  jsonRpc,
  lookupWasm,
  type NetworkConfig,
  NotFound,
} from "@motion-carried/core";
import { type BooksEnv, sameNode } from "@motion-carried/indexer";
import { failoverFor } from "./failover.js";

/** What the pool's books need: where to read, and how to tell a treasury from any other account or contract. */
export interface PoolBooks {
  readonly env: BooksEnv;
  /** Whether the address is a treasury this pool can keep books for; the reason when it is not. */
  inspect(
    address: string,
    kind: "smart" | "classic",
  ): Promise<{ ok: true } | { ok: false; message: string }>;
}

export interface RpcBooksOptions {
  readonly network: NetworkConfig;
  readonly rpcUrl?: string;
  /** A second, separately run RPC to compare with. None by default on mainnet. */
  readonly rpcUrl2?: string;
  readonly horizonUrl?: string;
  readonly clock?: () => number;
  /** Token contracts, besides Stellar Asset Contracts, whose balances the books prove. */
  readonly verifiedTokens?: readonly string[];
  /** What one read of one treasury may spend (pages and seconds). */
  readonly budget?: { readonly pages: number; readonly seconds: number };
}

/** The testnet RPC the second reading defaults to; it is run by a different operator than the first. */
export const DEFAULT_SECOND_RPC: Readonly<Record<string, string>> = {
  testnet: DEFAULT_TESTNET_SECOND_RPC,
};

export function rpcBooks(opts: RpcBooksOptions): PoolBooks {
  const { network } = opts;
  const url = opts.rpcUrl ?? network.rpcUrl;
  const second = opts.rpcUrl2 ?? DEFAULT_SECOND_RPC[network.name];
  const horizon: JsonGet = jsonGet(opts.horizonUrl ?? network.horizonUrl);
  const rpc: JsonRpc | undefined = url ? jsonRpc(url) : undefined;
  const rpc2: JsonRpc | undefined =
    second && !(url !== undefined && sameNode(second, url)) ? jsonRpc(second) : undefined;
  const clock = opts.clock ?? (() => Math.floor(Date.now() / 1000));
  const nodes = failoverFor(network, second);
  return {
    env: {
      network,
      horizon,
      ...(rpc ? { rpc } : {}),
      ...(rpc2 ? { rpc2 } : {}),
      now: clock,
      ...(opts.budget ? { budget: opts.budget } : {}),
      ...(opts.verifiedTokens ? { verifiedTokens: new Set(opts.verifiedTokens) } : {}),
    },
    async inspect(address, kind) {
      if (kind === "classic") {
        try {
          await horizon.get(`/accounts/${address}`);
          return { ok: true };
        } catch (e) {
          if (e instanceof NotFound) {
            return { ok: false, message: "This account does not exist on the network yet." };
          }
          throw e;
        }
      }
      if (!rpc)
        return {
          ok: false,
          message: "This pool has no Soroban RPC, so it cannot keep smart treasuries.",
        };
      let hash: string;
      try {
        hash = await nodes.run((server) => fetchContractWasmHash(server, address));
      } catch (e) {
        const text = e instanceof Error ? e.message : String(e);
        if (/not found|not a wasm/i.test(text)) return { ok: false, message: text };
        throw e;
      }
      if (!lookupWasm(hash)) {
        return {
          ok: false,
          message:
            "This contract is not a smart account the product knows, so the pool will not keep books for it.",
        };
      }
      return { ok: true };
    },
  };
}
