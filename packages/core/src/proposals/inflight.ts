import type { Horizon, rpc } from "@stellar/stellar-sdk";
import { nonceConsumed } from "../accounts/nonce.js";
import { addressCredentials, parseAccountEntry } from "../accounts/proposal.js";
import type { NetworkConfig, NetworkName } from "../network.js";
import { markConsumed, releaseChunk, resumeSent, TransitionRefused } from "./lifecycle.js";
import { isClassicChunk, isSmartChunk, type Proposal, type Signable } from "./model.js";
import {
  type LookupPacing,
  type Reconciled,
  type ReconcileOutcome,
  reconcileClassicChunk,
  reconcileSmartChunk,
} from "./run.js";

/**
 * The executor's own durable note of a transaction it is about to send or has sent: enough to find
 * the transaction on the chain again after a crash or an answer of "unknown", and to settle the
 * chunk from what the chain shows. It is written before the transaction is sent and removed when the
 * chunk is settled.
 *
 * It is a convenience for recovery, not what keeps a chunk from being paid twice. That is the
 * network: a smart chunk's authorization carries a nonce the network spends once, and a classic
 * transaction carries a sequence number the network spends once. A lost or stale record can
 * therefore cost a wait or a fee, never a second payment.
 */
export const SENT_FORMAT = "motion-carried-sent";

export interface SentRecord {
  readonly format: typeof SENT_FORMAT;
  readonly version: 1;
  readonly proposal: string;
  readonly network: NetworkName;
  readonly treasury: string;
  readonly chunk: number;
  /** The hash that was sent: the transaction's own (smart) or the chunk's inner transaction (classic). */
  readonly txHash: string;
  /** Unix seconds when it was sent. */
  readonly at: number;
  /** Unix seconds after which it can no longer land. */
  readonly validUntil: number;
  /** What the network spends once for this chunk. */
  readonly guard:
    | { readonly kind: "nonce"; readonly nonce: string }
    | { readonly kind: "sequence"; readonly sequence: string };
}

const HEX64 = /^[0-9a-f]{64}$/;

/** What the network spends once for a chunk: its authorization's nonce or its transaction's sequence number. */
function guardOf(signable: Signable): SentRecord["guard"] | undefined {
  if (isClassicChunk(signable)) return { kind: "sequence", sequence: signable.sequence };
  const entry = addressCredentials(parseAccountEntry(signable));
  return entry ? { kind: "nonce", nonce: entry.nonce.toString() } : undefined;
}

/** The record to keep for a chunk that is in the sent state, or undefined when it is not. */
export function sentRecordOf(p: Proposal, index: number): SentRecord | undefined {
  const c = p.chunks[index];
  if (c?.state !== "submitted" || !c.txHash || c.submittedAt === undefined) return undefined;
  if (c.validUntil === undefined) return undefined;
  const guard = guardOf(c.signable);
  if (!guard) return undefined;
  return {
    format: SENT_FORMAT,
    version: 1,
    proposal: p.id,
    network: p.network,
    treasury: p.treasury,
    chunk: index,
    txHash: c.txHash,
    at: c.submittedAt,
    validUntil: c.validUntil,
    guard,
  };
}

/** Read a record from text. Throws a plain error when it is not one. */
export function parseSentRecord(text: string): SentRecord {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("This is not a record of a sent transaction (it is not JSON)");
  }
  const r = raw as Partial<SentRecord> | null;
  const g = r?.guard as { kind?: unknown; nonce?: unknown; sequence?: unknown } | undefined;
  const ok =
    r?.format === SENT_FORMAT &&
    r.version === 1 &&
    typeof r.proposal === "string" &&
    HEX64.test(r.proposal) &&
    typeof r.txHash === "string" &&
    HEX64.test(r.txHash) &&
    typeof r.treasury === "string" &&
    (r.network === "testnet" || r.network === "mainnet") &&
    Number.isSafeInteger(r.chunk) &&
    Number.isSafeInteger(r.at) &&
    Number.isSafeInteger(r.validUntil) &&
    ((g?.kind === "nonce" && typeof g.nonce === "string") ||
      (g?.kind === "sequence" && typeof g.sequence === "string"));
  if (!ok) throw new Error("This is not a record of a sent transaction");
  return r as SentRecord;
}

/** One record's fate after it was checked against the chain. */
export interface SentResult {
  readonly chunk: number;
  readonly txHash: string;
  /**
   * `executed`, `failed`, `released`: settled, the record can go. `consumed`: the authorization was
   * used on chain and no transaction is verified yet; the record's hash is still worth keeping.
   * `waiting`: it can still land, ask again after its deadline. `stale`: the record does not belong
   * to this proposal as it stands (another proposal, a chunk that already ran, a changed chunk).
   */
  readonly outcome: ReconcileOutcome | "consumed" | "stale";
  readonly detail?: string;
  /** True when the record has done its job and can be deleted. */
  readonly done: boolean;
}

export interface SentReconciliation {
  readonly proposal: Proposal;
  readonly results: readonly SentResult[];
}

export interface ChainReaders {
  readonly rpc?: rpc.Server;
  readonly horizon?: Horizon.Server;
}

const misfit = (p: Proposal, r: SentRecord): string | undefined => {
  if (r.proposal !== p.id || r.network !== p.network || r.treasury !== p.treasury)
    return "It belongs to another proposal.";
  const chunk = p.chunks[r.chunk];
  if (!chunk) return "The proposal has no such chunk.";
  if (chunk.state === "executed") return "That chunk already ran.";
  const guard = guardOf(chunk.signable);
  if (!guard || JSON.stringify(guard) !== JSON.stringify(r.guard))
    return "The chunk's authorization or sequence number is not the one that was sent.";
  return undefined;
};

/**
 * Check what an executor wrote down before sending against the chain, and settle each chunk from what
 * the chain shows (`reconcileSmartChunk` and `reconcileClassicChunk`, which decide everything from the
 * transaction itself). Chunks are taken in order and a chunk that cannot be settled stops the later
 * ones from being resumed. A transaction the RPC no longer remembers is settled from the guard
 * instead: a spent nonce means the authorization was used (consumed, not paid until a transaction is
 * verified), and an unspent one past the transaction's deadline means it can no longer land.
 */
export async function reconcileSent(
  p0: Proposal,
  records: readonly SentRecord[],
  chain: ChainReaders,
  network: NetworkConfig,
  now: number,
  /** How a classic transaction is looked up on Horizon; see `reconcileClassicChunk`. */
  pacing?: LookupPacing,
): Promise<SentReconciliation> {
  let p = p0;
  const results: SentResult[] = [];
  const ordered = [...records].sort((a, b) => a.chunk - b.chunk);
  let blocked = false;
  for (const r of ordered) {
    const why = misfit(p, r);
    if (why) {
      results.push({ chunk: r.chunk, txHash: r.txHash, outcome: "stale", detail: why, done: true });
      continue;
    }
    if (blocked) {
      results.push({
        chunk: r.chunk,
        txHash: r.txHash,
        outcome: "waiting",
        detail: "An earlier chunk is not settled yet.",
        done: false,
      });
      continue;
    }
    try {
      p = resumeSent(p, r.chunk, { txHash: r.txHash, at: r.at, validUntil: r.validUntil });
    } catch (e) {
      if (!(e instanceof TransitionRefused)) throw e;
      results.push({
        chunk: r.chunk,
        txHash: r.txHash,
        outcome: "stale",
        detail: e.message,
        done: true,
      });
      continue;
    }
    let rec: Reconciled | undefined =
      r.guard.kind === "sequence"
        ? chain.horizon
          ? await reconcileClassicChunk(chain.horizon, network, p, r.chunk, now, pacing)
          : undefined
        : chain.rpc
          ? await reconcileSmartChunk(chain.rpc, network, p, r.chunk, now)
          : undefined;
    if (!rec) throw new Error("A chain connection is needed to settle a sent transaction");
    let outcome: SentResult["outcome"] = rec.outcome;
    let detail = rec.detail;
    if (rec.outcome === "unknown" && r.guard.kind === "nonce" && chain.rpc) {
      // The RPC no longer holds the transaction. Its authorization's nonce still tells whether it was used.
      const chunk = p.chunks[r.chunk];
      const account = chunk && isSmartChunk(chunk.signable) ? chunk.signable.account : undefined;
      if (account && (await nonceConsumed(chain.rpc, account, r.guard.nonce))) {
        rec = { proposal: markConsumed(rec.proposal, r.chunk, now), outcome: "released" };
        outcome = "consumed";
        detail =
          "The authorization was used on the chain, so the payment may have gone through. It is not counted as paid until its transaction is verified: look at the treasury's history and give the pool the transaction hash.";
      } else if (now > r.validUntil) {
        rec = { proposal: releaseChunk(rec.proposal, r.chunk, now), outcome: "released" };
        outcome = "released";
        detail =
          "The network no longer remembers this transaction, its time to land has passed and its authorization is unused, so it is sent again only if the checks pass.";
      }
    }
    p = rec.proposal;
    const done = outcome !== "waiting" && outcome !== "unknown";
    if (!done) blocked = true;
    results.push({
      chunk: r.chunk,
      txHash: r.txHash,
      outcome,
      ...(detail === undefined ? {} : { detail }),
      done: done && outcome !== "consumed",
    });
    if (outcome === "consumed") blocked = true;
  }
  return { proposal: p, results };
}

export interface LoadedSent {
  readonly records: readonly SentRecord[];
  /** Notes that look like records of this proposal but could not be read; they are left alone. */
  readonly unreadable: readonly string[];
}

/**
 * Where an executor keeps its notes of sent transactions: a directory of files for the CLI, the
 * browser's own storage for a page. The note is written before the transaction is sent (see
 * `syncSentNotes`), so a store must have it on hand, not in a queue, when `save` returns.
 */
export interface SentNotes {
  /** The notes of one proposal on one network. A note that cannot be read never hides the others. */
  load(network: NetworkName, proposal: string): LoadedSent;
  /** Replaces the note of the same chunk. */
  save(record: SentRecord): void;
  remove(key: Pick<SentRecord, "network" | "proposal" | "chunk">): void;
}

/**
 * Make the notes match a proposal as the run now sees it: every chunk in the sent state has its
 * note (replaced when the transaction was sent again), and every other chunk has none. Called, and
 * awaited, before each step of a run, so the note exists before the transaction does.
 */
export function syncSentNotes(notes: SentNotes, p: Proposal): void {
  for (const c of p.chunks) {
    const r = sentRecordOf(p, c.index);
    if (r) notes.save(r);
    else notes.remove({ network: p.network, proposal: p.id, chunk: c.index });
  }
}

export interface EarlierSent extends SentReconciliation {
  readonly unreadable: readonly string[];
  /** Set when a chunk could not be settled: nothing may be sent until it has. */
  readonly stop?: string;
}

/**
 * Settle what this executor sent earlier, from the chain, before anything is sent again: after a
 * crash or a timeout the transaction may have landed. Notes of chunks that are settled are removed.
 */
export async function settleEarlier(
  notes: SentNotes,
  p: Proposal,
  chain: ChainReaders,
  network: NetworkConfig,
  now: number,
  pacing?: LookupPacing,
): Promise<EarlierSent> {
  const earlier = notes.load(p.network, p.id);
  if (earlier.records.length === 0) {
    return { proposal: p, results: [], unreadable: earlier.unreadable };
  }
  const settled = await reconcileSent(p, earlier.records, chain, network, now, pacing);
  let stop: string | undefined;
  for (const r of settled.results) {
    if (r.done) notes.remove({ network: p.network, proposal: p.id, chunk: r.chunk });
    else stop = `Chunk ${r.chunk + 1}: ${r.outcome}.`;
  }
  return { ...settled, unreadable: earlier.unreadable, ...(stop ? { stop } : {}) };
}
