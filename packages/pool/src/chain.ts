import {
  AccountNotFound,
  addressCredentials,
  type ChunkConfirmation,
  type ChunkRecord,
  ContractReadError,
  confirmChunk,
  createHorizon,
  DEFAULT_TESTNET_SECOND_RPC,
  findChunkTransaction,
  isSmartChunk,
  isTransient,
  type NetworkConfig,
  nonceConsumed,
  nonceConsumedMany,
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
import { type Failover, failoverFor } from "./failover.js";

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
  /** Whether `state` would answer from what is already held, with no read of the network. A chain that does not say is taken to read every time. */
  cached?(kind: ProposalKind, treasury: string): boolean;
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
  /** The same for several chunks of one proposal in as few reads as the node allows, in the order given. A chain that does not say is asked chunk by chunk. */
  nonceStates?(chunks: readonly ChunkRecord[]): Promise<boolean[]>;
  /**
   * The hash of the transaction that used a smart chunk's authorization, found without any hint
   * (bounded by what the RPC keeps). A candidate only: it still goes through `confirm`.
   */
  findExecution(chunk: ChunkRecord): Promise<string | undefined>;
  /** Sentences for an operator about reads the first node did not answer and the second did, or neither (empty when there is nothing to say). */
  notes?(now: number): string[];
}

export interface RpcChainOptions {
  readonly network: NetworkConfig;
  readonly directory?: PolicyDirectory;
  readonly source?: string;
  /** Seconds a reading is reused for the same treasury. */
  readonly cacheSeconds?: number;
  readonly clock?: () => number;
  /** A second Soroban RPC to ask again, whole, when the first does not answer. The testnet's default is the one the books compare against. */
  readonly secondRpcUrl?: string;
  /** The pair of nodes itself, for a test; otherwise made from the network and `secondRpcUrl`. */
  readonly nodes?: Failover;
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

/**
 * Whether a failed state read is the contract's own refusal of the first question every smart
 * account answers (how many rules it has): the address is a contract that is not a smart account,
 * which does not change, unlike a node that failed or a call that ran out of budget.
 */
export function notASmartAccount(e: unknown): e is ContractReadError {
  return e instanceof ContractReadError && e.fn === "get_context_rules_count";
}

/** How long the answer "this contract does not answer as a smart account" is kept, in milliseconds. */
export const NOT_AN_ACCOUNT_KEEP_MS = 60_000;

/**
 * How long the answer "the network has no such account" is kept, in milliseconds. It is short
 * because the remedy for it is to fund the account, and a funded one should be seen soon.
 */
export const ACCOUNT_NOT_FOUND_KEEP_MS = 30_000;

/**
 * Readings of a treasury's state, reused briefly. A reading the pool holds costs the network nothing
 * (`cached` says so, so the pool wide budget is not spent on it). A contract that is not a smart
 * account does not become one, and the host's refusal of a call is the contract's own answer, not a
 * network that failed: that answer is kept for a minute, so asking again about it costs the
 * network nothing either. An address the network has no account for is kept for half a minute, since
 * funding it is the remedy and that should be seen soon. Any other failed read is forgotten at once.
 */
export function stateCache(
  read: (kind: ProposalKind, treasury: string) => Promise<TreasuryState>,
  opts: { readonly ttlMs: number; readonly clock?: () => number },
): Pick<PoolChain, "state" | "cached"> & { cached: NonNullable<PoolChain["cached"]> } {
  const clock = opts.clock ?? (() => Date.now());
  const cache = new Map<string, { at: number; keep: number; value: Promise<TreasuryState> }>();
  const fresh = (key: string): { value: Promise<TreasuryState> } | undefined => {
    const hit = cache.get(key);
    return hit && clock() - hit.at < hit.keep ? hit : undefined;
  };
  return {
    cached: (kind, treasury) => fresh(`${kind}:${treasury}`) !== undefined,
    state(kind, treasury) {
      const key = `${kind}:${treasury}`;
      const hit = fresh(key);
      if (hit) return hit.value;
      const value = read(kind, treasury);
      const entry = { at: clock(), keep: opts.ttlMs, value };
      cache.set(key, entry);
      value.catch((e: unknown) => {
        if (notASmartAccount(e)) entry.keep = NOT_AN_ACCOUNT_KEEP_MS;
        else if (e instanceof AccountNotFound) entry.keep = ACCOUNT_NOT_FOUND_KEEP_MS;
        else cache.delete(key);
      });
      if (cache.size > 500)
        for (const [k, v] of cache) if (clock() - v.at >= v.keep) cache.delete(k);
      return value;
    },
  };
}

/** The real chain, through public Soroban RPC and Horizon. Readings are cached briefly per treasury. */
export function rpcChain(opts: RpcChainOptions): PoolChain {
  const { network } = opts;
  const nodes =
    opts.nodes ??
    failoverFor(
      network,
      opts.secondRpcUrl ?? (network.name === "testnet" ? DEFAULT_TESTNET_SECOND_RPC : undefined),
    );
  const horizon = createHorizon(network);
  const directory = opts.directory ?? TESTNET_POLICIES;
  const source = opts.source ?? TESTNET_READ_SOURCE;
  const ttl = (opts.cacheSeconds ?? 5) * 1000;
  const clock = opts.clock ?? (() => Date.now());
  const states = stateCache(
    (kind, treasury) =>
      kind === "smart"
        ? nodes.run((rpc) =>
            retried(() => readSmartState(rpc, network, treasury, source, directory, { horizon })),
          )
        : retried(() => readClassicState(horizon, treasury, Math.floor(clock() / 1000))),
    { ttlMs: ttl, clock },
  );
  return {
    network,
    ed25519Verifiers: [TESTNET_CONTRACTS.ed25519Verifier],
    webauthnVerifiers: [TESTNET_CONTRACTS.webauthnVerifier],
    notes: (now) => nodes.notes(now),
    ledger: async () => (await nodes.run((rpc) => retried(() => rpc.getLatestLedger()))).sequence,
    oldestLedger: async () =>
      (await nodes.run((rpc) => retried(() => rpc.getHealth()))).oldestLedger ?? 1,
    cached: states.cached,
    state: states.state,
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
      nodes.run((rpc) => retried(() => confirmChunk({ rpc, horizon }, network, chunk, txHash))),
    nonceUsed: async (chunk) => {
      if (!isSmartChunk(chunk.signable)) return false;
      const signable = chunk.signable;
      const entry = addressCredentials(parseAccountEntry(signable));
      if (!entry) return false;
      return nodes.run((rpc) =>
        retried(() => nonceConsumed(rpc, signable.account, entry.nonce.toString())),
      );
    },
    nonceStates: async (chunks) => {
      const asked = chunks.map((chunk) => {
        if (!isSmartChunk(chunk.signable)) return undefined;
        const entry = addressCredentials(parseAccountEntry(chunk.signable));
        return entry
          ? { address: chunk.signable.account, nonce: entry.nonce.toString() }
          : undefined;
      });
      const real = asked.filter((a) => a !== undefined);
      if (real.length === 0) return asked.map(() => false);
      const used = await nodes.run((rpc) => retried(() => nonceConsumedMany(rpc, real)));
      let at = 0;
      return asked.map((a) => (a === undefined ? false : (used[at++] ?? false)));
    },
    findExecution: (chunk) =>
      nodes.run((rpc) => retried(() => findChunkTransaction(rpc, network, chunk))),
  };
}
