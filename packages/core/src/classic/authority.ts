// Who can still sign for a classic account: the one piece of arithmetic that creating a multisig,
// changing its signers and reading someone else's transaction all rest on. It lives here so that
// they cannot disagree about whether an account is locked.
import { xdr } from "@stellar/stellar-sdk";
import type { ClassicAccountInfo, ClassicSignerInfo } from "./threshold.js";

/** The most signers an account holds besides its own key: the ledger entry's signer list, which does not hold the master key. */
export const MAX_CLASSIC_SIGNERS = xdr.MAX_SIGNERS;
/** A weight or a threshold is one byte. */
export const MAX_CLASSIC_WEIGHT = 255;

/** Only a plain Ed25519 key can sign an ordinary approval; hash, pre-authorized and payload signers cannot. */
export const canSign = (s: { readonly type: string }): boolean => s.type === "ed25519_public_key";

/** The weight the signers who can sign an ordinary approval add up to. */
export const signingWeight = (
  signers: readonly { readonly type: string; readonly weight: number }[],
): number => signers.filter(canSign).reduce((n, s) => n + s.weight, 0);

/** A threshold of 0 still needs one signature of weight above 0. */
export const need = (threshold: number): number => Math.max(threshold, 1);

/** Whether signers adding up to `total` can meet `threshold`. */
export const reachable = (total: number, threshold: number): boolean => total >= need(threshold);

export interface Lockout {
  /** What the signers who can sign add up to. */
  readonly total: number;
  /** No payment (the medium threshold) could ever be signed. */
  readonly payments: boolean;
  /** No change of signers (the high threshold) could ever be signed: the account could never be repaired. */
  readonly signers: boolean;
  /** The low threshold, which approves a revocation of a prepared transaction, is out of reach. */
  readonly low: boolean;
}

/** Which thresholds the signers of an account could never meet. */
export function lockoutOf(
  signers: readonly ClassicSignerInfo[],
  thresholds: ClassicAccountInfo["thresholds"],
): Lockout {
  const total = signingWeight(signers);
  return {
    total,
    payments: !reachable(total, thresholds.medium),
    signers: !reachable(total, thresholds.high),
    low: !reachable(total, thresholds.low),
  };
}
