import { StrKey, type Transaction, type xdr } from "@stellar/stellar-sdk";
import { equalBytes, toHex } from "../bytes.js";

export type ThresholdCategory = "low" | "medium" | "high";

export interface ClassicSignerInfo {
  /** The signer key (G address for ordinary keys). */
  readonly key: string;
  readonly weight: number;
  /** Horizon signer type, for example ed25519_public_key. */
  readonly type: string;
}

/** The part of an account record the threshold check needs (as Horizon returns it). */
export interface ClassicAccountInfo {
  readonly id: string;
  readonly signers: readonly ClassicSignerInfo[];
  readonly thresholds: { readonly low: number; readonly medium: number; readonly high: number };
}

const RANK: Record<ThresholdCategory, number> = { low: 0, medium: 1, high: 2 };

/**
 * Threshold category of one operation under the protocol rules: allow-trust style
 * and bump-sequence operations are low, account merge is high, set options is
 * high when it touches signers, thresholds or the master weight, and everything
 * else is medium.
 */
export function operationCategory(op: xdr.Operation): ThresholdCategory {
  switch (op.body.type) {
    case "allowTrust":
    case "setTrustLineFlags":
    case "bumpSequence":
    case "claimClaimableBalance":
    case "inflation":
      return "low";
    case "accountMerge":
      return "high";
    case "setOptions": {
      const o = op.body.setOptionsOp;
      const touchesAuthority =
        o.masterWeight != null ||
        o.lowThreshold != null ||
        o.medThreshold != null ||
        o.highThreshold != null ||
        o.signer != null;
      return touchesAuthority ? "high" : "medium";
    }
    case "invokeHostFunction":
    case "extendFootprintTtl":
    case "restoreFootprint":
      return "medium";
    default:
      return "medium";
  }
}

/** A transaction needs the highest category among its operations. */
export function transactionCategory(tx: Transaction): ThresholdCategory {
  let best: ThresholdCategory = "low";
  const env = tx.toEnvelope();
  if (env.type !== "envelopeTypeTx") throw new Error("Unexpected envelope kind");
  for (const op of env.v1.tx.operations) {
    const c = operationCategory(op);
    if (RANK[c] > RANK[best]) best = c;
  }
  return best;
}

export interface ThresholdResult {
  readonly category: ThresholdCategory;
  readonly required: number;
  readonly collected: number;
  readonly met: boolean;
  /** Signers that counted, with their weights. */
  readonly counted: readonly { readonly key: string; readonly weight: number }[];
  /** Signers of the account that have not signed, with their weights. */
  readonly missing: readonly { readonly key: string; readonly weight: number }[];
  /** Signatures on the transaction that belong to no signer of the account. */
  readonly unknown: readonly string[];
}

/**
 * Compare the signatures on a transaction with the account's signer weights and
 * the threshold the transaction needs. A signature counts once, matched by its
 * hint to a signer whose signature verifies against the transaction hash.
 */
export function checkClassicThreshold(
  tx: Transaction,
  account: ClassicAccountInfo,
  verify: (signerKey: string, signature: Uint8Array) => boolean,
): ThresholdResult {
  const category = transactionCategory(tx);
  const required = account.thresholds[category];
  const counted: { key: string; weight: number }[] = [];
  const unknown: string[] = [];
  const used = new Set<string>();
  for (const sig of tx.signatures) {
    const hint = new Uint8Array(sig.hint.value);
    const signature = new Uint8Array(sig.signature.value);
    const match = account.signers.find(
      (s) =>
        s.type === "ed25519_public_key" &&
        !used.has(s.key) &&
        equalBytes(hintOf(s.key), hint) &&
        verify(s.key, signature),
    );
    if (match) {
      used.add(match.key);
      counted.push({ key: match.key, weight: match.weight });
    } else {
      unknown.push(toHex(hint));
    }
  }
  const collected = counted.reduce((n, s) => n + s.weight, 0);
  return {
    category,
    required,
    collected,
    met: collected >= required && collected > 0,
    counted,
    missing: account.signers
      .filter((s) => !used.has(s.key) && s.weight > 0)
      .map((s) => ({ key: s.key, weight: s.weight })),
    unknown,
  };
}

function hintOf(key: string): Uint8Array {
  return StrKey.decodeEd25519PublicKey(key).subarray(-4);
}
