import type { Horizon } from "@stellar/stellar-sdk";

/** The network's minimum fee for one operation, in stroops. */
export const MIN_BASE_FEE = 100;
/** The most this product will put on one operation, in stroops (0.1 XLM): a typo or a hostile node cannot cost more. */
export const MAX_BASE_FEE = 1_000_000;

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

/**
 * The fee to put on a classic transaction, per operation. A transaction's fee is part of what every
 * signer signs, so it is chosen when the proposal is made and cannot be raised later without asking
 * for new approvals (a fee-bump wrapper can pay more at execution time without changing it). It is
 * twice the network's 90th percentile charged fee over the last ledgers, never below the minimum and
 * never above the limit; an explicit fee wins. If the network cannot be asked, the minimum is used
 * and the basis says so.
 */
export async function chooseBaseFee(
  horizon: Pick<Horizon.Server, "feeStats">,
  explicit?: string,
  margin = 2,
): Promise<BaseFeeChoice> {
  if (explicit !== undefined) {
    return { baseFee: parseBaseFee(explicit), basis: "the fee you gave" };
  }
  try {
    const stats = await horizon.feeStats();
    const p90 = Number(stats.fee_charged.p90);
    if (Number.isFinite(p90) && p90 > 0) {
      const chosen = Math.min(MAX_BASE_FEE, Math.max(MIN_BASE_FEE, Math.ceil(p90 * margin)));
      return {
        baseFee: String(chosen),
        basis: `${margin} times the network's recent 90th percentile fee (${p90} stroops per operation), at least ${MIN_BASE_FEE}`,
      };
    }
  } catch {
    // Falls through to the minimum.
  }
  return {
    baseFee: String(MIN_BASE_FEE),
    basis: `the network minimum (the network's recent fees could not be read)`,
  };
}
