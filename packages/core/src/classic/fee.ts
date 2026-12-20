import { type Horizon, Transaction, TransactionBuilder } from "@stellar/stellar-sdk";

/** The network's minimum fee for one operation, in stroops. */
export const MIN_BASE_FEE = 100;
/** The most a person may ask for on one operation with an explicit fee, in stroops (0.1 XLM): a typo or a hostile node cannot cost more. */
export const MAX_BASE_FEE = 1_000_000;
/** The most the proposal-time fee picks by itself, per operation (0.001 XLM): the signed fee is only a floor, the execution bump carries the real price. */
export const INNER_FEE_CAP = 10_000;
/** The most the execution-time market fee picks by itself, per operation (0.01 XLM). */
export const MARKET_FEE_CAP = 100_000;
/** How far above the network's recent 90th percentile the execution-time fee is set. */
export const MARKET_MARGIN = 1.5;

export interface BaseFeeChoice {
  /** Stroops per operation, as text. */
  readonly baseFee: string;
  /** Where it came from, in a sentence a person can read. */
  readonly basis: string;
}

/** Check a fee the user typed: whole stroops per operation within the limits. */
export function parseBaseFee(text: string): string {
  if (!/^[0-9]+$/.test(text.trim())) {
    throw new Error("A fee is a whole number of stroops per operation, for example 200.");
  }
  const n = Number(text.trim());
  if (n < MIN_BASE_FEE || n > MAX_BASE_FEE) {
    throw new Error(
      `A fee is between ${MIN_BASE_FEE} and ${MAX_BASE_FEE} stroops per operation (the network's minimum is ${MIN_BASE_FEE}).`,
    );
  }
  return String(n);
}

const FALLBACK = {
  baseFee: String(MIN_BASE_FEE),
  basis: "the network minimum (the network's recent fees could not be read)",
};

type FeeStats = Pick<Horizon.Server, "feeStats">;

async function recent(horizon: FeeStats, percentile: "p50" | "p90"): Promise<number | undefined> {
  try {
    const stats = await horizon.feeStats();
    const n = Number(stats.fee_charged[percentile]);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The fee a classic proposal carries, per operation. A transaction's fee is part of what every
 * signer signs, so it is fixed when the proposal is made; it is kept modest on purpose because it
 * is only a floor: `carried execute` wraps the signed transaction in a fee-bump at the market rate
 * of that day, paid by the executor's key, so a fee spike after signing never needs new signatures.
 * It is the network's median charged fee over the last ledgers, never below the minimum and never
 * above INNER_FEE_CAP; an explicit fee wins. If the network cannot be asked, the minimum is used and
 * the basis says so.
 */
export async function chooseInnerFee(horizon: FeeStats, explicit?: string): Promise<BaseFeeChoice> {
  if (explicit !== undefined) {
    return { baseFee: parseBaseFee(explicit), basis: "the fee you gave" };
  }
  const p50 = await recent(horizon, "p50");
  if (p50 === undefined) return FALLBACK;
  const chosen = Math.min(INNER_FEE_CAP, Math.max(MIN_BASE_FEE, Math.ceil(p50)));
  return {
    baseFee: String(chosen),
    basis: `the network's recent median fee (${p50} stroops per operation), at least ${MIN_BASE_FEE}`,
  };
}

/**
 * The fee a fee-bump (or a transaction signed and sent at once) offers at the moment it is sent,
 * per operation: 1.5 times the network's recent 90th percentile charged fee, never below the
 * minimum and never above MARKET_FEE_CAP; an explicit fee wins. The network charges only what the
 * ledger needs, so the offered rate is a ceiling that is rarely reached.
 */
export async function chooseMarketFee(
  horizon: FeeStats,
  explicit?: string,
): Promise<BaseFeeChoice> {
  if (explicit !== undefined) {
    return { baseFee: parseBaseFee(explicit), basis: "the fee you gave" };
  }
  const p90 = await recent(horizon, "p90");
  if (p90 === undefined) return FALLBACK;
  const chosen = Math.min(MARKET_FEE_CAP, Math.max(MIN_BASE_FEE, Math.ceil(p90 * MARKET_MARGIN)));
  return {
    baseFee: String(chosen),
    basis: `${MARKET_MARGIN} times the network's recent 90th percentile fee (${p90} stroops per operation), at least ${MIN_BASE_FEE}`,
  };
}

/** Stroops as XLM text without trailing zeros: 200 is 0.00002. */
export function stroopsAsXlm(stroops: bigint | number): string {
  const n = BigInt(stroops);
  const whole = n / 10_000_000n;
  const frac = (n % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/**
 * The fee a screen shows: what the signed transaction carries, who pays it by default and when the
 * treasury pays instead. `innerTotal` is the whole fee of the signed transaction.
 */
export function describeFee(innerTotal: bigint | number, operations: number): string {
  const total = BigInt(innerTotal);
  return `Fee: about ${stroopsAsXlm(total)} XLM (${total / BigInt(Math.max(1, operations))} stroops per operation, ${operations} operation${operations === 1 ? "" : "s"}) in the signed transaction. By default carried execute wraps it in a fee-bump paid from the executor's own key at the market rate of that day, so nobody signs again if fees rise; anyone who holds the signed pieces can submit it as signed instead, and the treasury then pays the fee it carries.`;
}

/**
 * Why a key cannot pay a fee-bump on its own, in plain words, or nothing. The wrapper is signed by that
 * key alone, so the key needs its account's low threshold by itself, and the account must hold the whole
 * bid above its reserve (the network charges only what the ledger needs, but it checks the bid).
 */
export function feePayerRefusal(
  account: {
    readonly signers: readonly { readonly key: string; readonly weight: number }[];
    readonly thresholds: { readonly low_threshold: number };
  },
  key: string,
  spendable: bigint,
  bid: bigint,
): string | undefined {
  const weight = account.signers.find((x) => x.key === key)?.weight ?? 0;
  const low = account.thresholds.low_threshold;
  if (weight < Math.max(low, 1)) {
    return `The key ${key} cannot sign for its own account alone (its weight is ${weight}, the account's low threshold is ${low}), so the network would refuse the fee-bump. Pay with another key (--fee-payer NAME), or use --no-bump.`;
  }
  if (spendable < bid) {
    return `The account of ${key} holds ${stroopsAsXlm(spendable < 0n ? 0n : spendable)} XLM above its reserve, and the largest fee-bump here bids up to ${stroopsAsXlm(bid)} XLM (the network charges only what the ledger needs, but the account must cover the whole bid). Fund it, give a lower --fee, or pay with another key (--fee-payer NAME).`;
  }
  return undefined;
}

/** The fee a signed (or unsigned) classic transaction carries: the whole fee in stroops and its number of operations. */
export function carriedFee(
  txXdr: string,
  networkPassphrase: string,
): { readonly total: bigint; readonly operations: number } {
  const tx = TransactionBuilder.fromXDR(txXdr, networkPassphrase);
  if (!(tx instanceof Transaction)) throw new Error("A fee-bump envelope cannot be a proposal");
  return { total: BigInt(tx.fee), operations: tx.operations.length };
}
