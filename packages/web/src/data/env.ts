import {
  type ChainReaders,
  createHorizon,
  createRpc,
  type NetworkConfig,
  type PasskeyOrigins,
  PoolClient,
  type Proposal,
  passkeyOriginsWith,
  poolKey,
  type SentNotes,
  type SignerNames,
  sameDraftReads,
  type WebSettings,
} from "@motion-carried/core";
import { type BrowserChecker, type IndependentResult, runIndependent } from "./independent.js";
import type { TokenStore } from "./tokens.js";

/** What every loader works with: the configured network and pool, the chain readers and the tokens held. */
export interface AppEnv {
  readonly network: NetworkConfig;
  readonly poolUrl: string | undefined;
  /** The RPC the books are compared with; absent where the network has none. */
  readonly secondRpcUrl: string | undefined;
  /** Made on first use, so a read that needs only Horizon never opens an RPC. Without an RPC address the RPC is absent. */
  readonly readers: ChainReaders;
  /** The origins an approval is checked against when it is verified here: the product's and this page's own. */
  readonly passkey: PasskeyOrigins;
  /** The sites the hosted pool and the command line accept passkey approvals from: the product's own list, never one that holds this page. */
  readonly acceptedSites: readonly string[];
  readonly tokens: TokenStore;
  /** Where the notes of transactions this browser sent are kept, so a reload settles them from the chain first. */
  readonly notes: SentNotes;
  /** The names this browser holds for signers (passkeys registered here), read when a screen is drawn: the one label of a signer adds them. */
  readonly signerNames: () => SignerNames;
  /** Unix seconds. */
  readonly now: () => number;
  /** The independent check of a proposal, run in this browser by the second implementation; never throws. */
  readonly independent: (p: Proposal) => Promise<IndependentResult>;
  /**
   * A client for the configured pool. With `check` (the default) every answer is verified and every
   * executed chunk is checked against the chain, as the command line does; the read tokens saved for
   * the pool are sent unless `tokens` names others. Throws a plain sentence when no pool is configured.
   */
  client(check?: boolean, tokens?: readonly string[]): PoolClient;
}

export interface AppEnvOptions {
  /** The names held for signers; absent where a screen has none. */
  readonly signerNames?: () => SignerNames;
  readonly notes: SentNotes;
  /** The page's own origin, accepted for passkey approvals next to the product's. */
  readonly origin?: string;
  /** More sites a passkey is accepted on besides the product's (a self-hosted copy: the build setting VITE_PASSKEY_ORIGINS). */
  readonly sites?: readonly string[];
  readonly now?: () => number;
  readonly fetch?: typeof fetch;
  /** The independent check; without one every check reports that it did not run. */
  readonly independent?: BrowserChecker;
}

/**
 * The app as ONE draft sees it: the same chain and pool, with a Soroban RPC that asks the node once
 * for a treasury read it is asked twice in exactly the same words while the draft goes on. Made for
 * each draft and dropped with it, so a second draft reads the chain again.
 */
export function forOneDraft(app: AppEnv): AppEnv {
  const server = app.readers.rpc;
  if (!server) return app;
  const horizon = app.readers.horizon;
  return { ...app, readers: { rpc: sameDraftReads(server), ...(horizon ? { horizon } : {}) } };
}

export function makeAppEnv(
  settings: WebSettings,
  tokens: TokenStore,
  options: AppEnvOptions,
): AppEnv {
  const { network, poolUrl, secondRpcUrl } = settings;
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
  const shared = new Map<boolean, PoolClient>();
  const sites = options.sites ?? [];
  const passkey = passkeyOriginsWith(options.origin ? [...sites, options.origin] : sites);
  return {
    network,
    poolUrl,
    secondRpcUrl,
    readers,
    passkey,
    acceptedSites: passkeyOriginsWith(sites).origins,
    tokens,
    notes: options.notes,
    signerNames: options.signerNames ?? (() => ({})),
    now,
    independent: (p) => runIndependent(options.independent, p),
    client(check = true, only) {
      // One client for the page: it remembers the highest version it has seen of each proposal, so
      // a pool that answers with an older one on a later read is caught only if the reads share it.
      if (only === undefined) {
        const have = shared.get(check);
        if (have) return have;
      }
      if (poolUrl === undefined) {
        throw new Error(
          `This app has no pool configured for the ${network.name}, so proposals, books and events cannot be read here.`,
        );
      }
      const scope = { pool: poolKey(poolUrl), network: network.name };
      const made = new PoolClient({
        baseUrl: poolUrl,
        passkey,
        ...(options.fetch ? { fetch: options.fetch } : {}),
        readTokens: (treasury) =>
          only ?? tokens.tokensFor(treasury ? { ...scope, treasury } : scope, now()),
        chain: check ? { network, readers } : false,
      });
      if (only === undefined) shared.set(check, made);
      return made;
    },
  };
}
