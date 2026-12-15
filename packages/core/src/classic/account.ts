import type { Horizon } from "@stellar/stellar-sdk";
import type { ClassicAccountInfo } from "./threshold.js";

/** Read signers, weights and thresholds of a classic account from Horizon. */
export async function loadClassicAccount(
  horizon: Horizon.Server,
  id: string,
): Promise<ClassicAccountInfo & { readonly sequence: string }> {
  const a = await horizon.loadAccount(id);
  return {
    id: a.accountId(),
    sequence: a.sequenceNumber(),
    signers: a.signers.map((s) => ({ key: s.key, weight: s.weight, type: s.type })),
    thresholds: {
      low: a.thresholds.low_threshold,
      medium: a.thresholds.med_threshold,
      high: a.thresholds.high_threshold,
    },
  };
}
