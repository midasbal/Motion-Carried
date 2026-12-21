import type { Horizon } from "@stellar/stellar-sdk";
import type { NetworkName } from "../network.js";
import type { ChainReaders } from "../proposals/inflight.js";
import { whyText } from "../text.js";
import type { PoolClient } from "./client.js";
import type { PoolListItem } from "./wire.js";

/** What Horizon says about one transaction, as plain data. Text fields (the memo) are the chain's: show them through plain(). */
export interface TransactionFacts {
  readonly hash: string;
  readonly ledger: number;
  /** Seconds since the epoch, from the closing time of the ledger it is in. */
  readonly closedAt: number;
  readonly successful: boolean;
  readonly sourceAccount: string;
  /** Who paid the fee; the same as the source unless the transaction is in a fee bump. */
  readonly feeAccount: string;
  readonly feeCharged: string;
  readonly operations: number;
  readonly memo?: { readonly type: string; readonly value: string };
  /** The hash of the transaction the signers approved, when this one is a fee bump around it. */
  readonly innerHash?: string;
}

interface HorizonTransaction {
  hash?: string;
  ledger_attr?: number;
  created_at?: string;
  successful?: boolean;
  source_account?: string;
  fee_account?: string;
  fee_charged?: string | number;
  operation_count?: number;
  memo_type?: string;
  memo?: string;
  inner_transaction?: { hash?: string };
}

/** A transaction as Horizon has it. Throws when Horizon does not know it or cannot be reached. */
export async function readTransaction(
  horizon: Horizon.Server,
  hash: string,
): Promise<TransactionFacts> {
  const tx = (await horizon
    .transactions()
    .transaction(hash)
    .call()) as unknown as HorizonTransaction;
  const closed = tx.created_at ? Date.parse(tx.created_at) : Number.NaN;
  return {
    hash: tx.hash ?? hash,
    ledger: tx.ledger_attr ?? 0,
    closedAt: Number.isNaN(closed) ? 0 : Math.floor(closed / 1000),
    successful: tx.successful === true,
    sourceAccount: tx.source_account ?? "",
    feeAccount: tx.fee_account ?? tx.source_account ?? "",
    feeCharged: String(tx.fee_charged ?? "0"),
    operations: tx.operation_count ?? 0,
    ...(tx.memo_type && tx.memo_type !== "none"
      ? { memo: { type: tx.memo_type, value: tx.memo ?? "" } }
      : {}),
    ...(tx.inner_transaction?.hash ? { innerHash: tx.inner_transaction.hash } : {}),
  };
}

/** Which proposals the pool says have a chunk behind this hash, on this network only. A summary is not trusted: open one with `client.fetch`. */
async function poolHits(
  client: PoolClient,
  network: NetworkName,
  hash: string,
): Promise<readonly PoolListItem[]> {
  return (await client.byTransaction(hash)).items.filter((i) => i.network === network);
}

/** A transaction hash, looked up in the pool and on the chain. */
export interface TransactionLookup {
  readonly hash: string;
  /**
   * The proposals the pool lists for this transaction, or for the transaction inside it when it is
   * a fee bump. Summaries only: the pool is never believed, so open one with `client.fetch` (which
   * verifies it) before showing anything of it.
   */
  readonly proposals: readonly PoolListItem[];
  /** The transaction's own facts from Horizon, when Horizon has it. */
  readonly transaction?: TransactionFacts;
  /** Plain sentences for the source that could not be read: the answer is then less than it could be. */
  readonly unavailable: readonly string[];
}

/**
 * Which proposal a transaction belongs to, and what the chain says about the transaction. A classic
 * payout sent in a fee bump shows on the chain under the wrapper's hash while the proposal is known
 * by the hash of the transaction the signers approved, so the inner hash Horizon names is asked
 * about when the wrapper's is not known. A source that cannot be read is said in `unavailable`; the
 * other still answers.
 */
export async function proposalOfTransaction(
  client: PoolClient,
  readers: ChainReaders,
  network: NetworkName,
  hash: string,
): Promise<TransactionLookup> {
  const unavailable: string[] = [];
  let transaction: TransactionFacts | undefined;
  try {
    if (!readers.horizon) throw new Error("no Horizon reader was given");
    transaction = await readTransaction(readers.horizon, hash);
  } catch (e) {
    if ((e as { response?: { status?: number } }).response?.status !== 404) {
      unavailable.push(`Horizon could not be read for this transaction (${whyText(e)}).`);
    }
  }
  let proposals: readonly PoolListItem[] = [];
  try {
    proposals = await poolHits(client, network, hash);
    if (proposals.length === 0 && transaction?.innerHash) {
      proposals = await poolHits(client, network, transaction.innerHash);
    }
  } catch (e) {
    unavailable.push(
      `The pool could not be asked which proposal this transaction belongs to (${whyText(e)}).`,
    );
  }
  return { hash, proposals, ...(transaction ? { transaction } : {}), unavailable };
}
