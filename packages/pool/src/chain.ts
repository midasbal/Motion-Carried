import {
  addressCredentials,
  type ChunkConfirmation,
  type ChunkRecord,
  confirmChunk,
  createHorizon,
  createRpc,
  findChunkTransaction,
  isSmartChunk,
  isTransient,
  type NetworkConfig,
  nonceConsumed,
  POOL_RETRY_PAUSE_MS,
  type PolicyDirectory,
  type ProposalKind,
  parseAccountEntry,
  readClassicState,
  readSmartState,
  TESTNET_CONTRACTS,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
  type TreasuryState,
} from "@motion-carried/core";

/**
 * What the pool needs from the network. The pool never signs; it only reads. Everything it
 * records as fact (membership, readiness, execution) comes through here.
 */
export interface PoolChain {
  readonly network: NetworkConfig;
  /** Verifiers whose 32 byte key data is an Ed25519 public key. */
  readonly ed25519Verifiers: readonly string[];
  /** Verifiers that check WebAuthn (passkey) signatures, the only ones whose proofs the pool verifies. */
  readonly webauthnVerifiers: readonly string[];
  ledger(): Promise<number>;
  /** The oldest ledger the RPC still holds; a smart treasury's books cannot start before it. */
  oldestLedger(): Promise<number>;
  /** Rules (smart) or signers and thresholds (classic) of the treasury, as of now. */
  state(kind: ProposalKind, treasury: string): Promise<TreasuryState>;
  /**
   * Whether the account's own key can still sign for it now: the account exists and lists its own
   * key as a signer with a weight above zero. A wallet signer of a smart treasury is that account.
   */
  masterKeyCanSign(account: string): Promise<boolean>;
  /**
   * Look a transaction up and decide whether it executed this chunk. Everything is read from the
   * chain: a hash is only where to look, never a claim to believe.
   */
  confirm(chunk: ChunkRecord, txHash: string): Promise<ChunkConfirmation>;
  /** Whether the authorization of a smart chunk has been used on chain (its nonce is consumed). */
  nonceUsed(chunk: ChunkRecord): Promise<boolean>;
  /**
   * The hash of the transaction that used a smart chunk's authorization, found without any hint
   * (bounded by what the RPC keeps). A candidate only: it still goes through `confirm`.
   */
  findExecution(chunk: ChunkRecord): Promise<string | undefined>;
}

export interface RpcChainOptions {
  readonly network: NetworkConfig;
  readonly directory?: PolicyDirectory;
  readonly source?: string;
  /** Seconds a reading is reused for the same treasury. */
  readonly cacheSeconds?: number;
  readonly clock?: () => number;
}

/**
 * One more try after a short pause when the public endpoint drops a request. The Soroban RPC already
 * repeats its own reads; this covers Horizon and the reads made of several calls.
 */
export async function retried<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (!isTransient(e)) throw e;
    await new Promise((r) => setTimeout(r, POOL_RETRY_PAUSE_MS));
    return fn();
  }
}

/** The real chain, through public Soroban RPC and Horizon. Readings are cached briefly per treasury. */
export function rpcChain(opts: RpcChainOptions): PoolChain {
  const { network } = opts;
  const rpc = createRpc(network);
  const horizon = createHorizon(network);
  const directory = opts.directory ?? TESTNET_POLICIES;
  const source = opts.source ?? TESTNET_READ_SOURCE;
  const ttl = (opts.cacheSeconds ?? 5) * 1000;
  const clock = opts.clock ?? (() => Date.now());
  const cache = new Map<string, { at: number; value: Promise<TreasuryState> }>();
  return {
    network,
    ed25519Verifiers: [TESTNET_CONTRACTS.ed25519Verifier],
    webauthnVerifiers: [TESTNET_CONTRACTS.webauthnVerifier],
    ledger: async () => (await retried(() => rpc.getLatestLedger())).sequence,
    oldestLedger: async () => (await retried(() => rpc.getHealth())).oldestLedger ?? 1,
    state(kind, treasury) {
      const key = `${kind}:${treasury}`;
      const hit = cache.get(key);
      if (hit && clock() - hit.at < ttl) return hit.value;
      const value: Promise<TreasuryState> =
        kind === "smart"
          ? retried(() => readSmartState(rpc, network, treasury, source, directory, { horizon }))
          : retried(() => readClassicState(horizon, treasury, Math.floor(clock() / 1000)));
      cache.set(key, { at: clock(), value });
      value.catch(() => cache.delete(key));
      if (cache.size > 500) for (const [k, v] of cache) if (clock() - v.at >= ttl) cache.delete(k);
      return value;
    },
    async masterKeyCanSign(account) {
      try {
        const found = await retried(() => horizon.loadAccount(account));
        return found.signers.some((s) => s.key === account && s.weight > 0);
      } catch (e) {
        if ((e as { response?: { status?: number } }).response?.status === 404) return false;
        throw e;
      }
    },
    confirm: (chunk, txHash) =>
      retried(() => confirmChunk({ rpc, horizon }, network, chunk, txHash)),
    nonceUsed: async (chunk) => {
      if (!isSmartChunk(chunk.signable)) return false;
      const signable = chunk.signable;
      const entry = addressCredentials(parseAccountEntry(signable));
      if (!entry) return false;
      return retried(() => nonceConsumed(rpc, signable.account, entry.nonce.toString()));
    },
    findExecution: (chunk) => retried(() => findChunkTransaction(rpc, network, chunk)),
  };
}
