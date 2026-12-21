import { type Memo, TransactionBuilder, type xdr } from "@stellar/stellar-sdk";
import { sha256 } from "./accounts/digest.js";
import { toHex } from "./bytes.js";
import { isSmartChunk, type Proposal } from "./proposals/model.js";

/**
 * The short code a person types, or a script names with --expect, to confirm a plan. It is a hash of
 * the whole plan, so a code shown for one plan cannot confirm another, and it is not something an
 * address or an id already on the screen gives away.
 */
export function planToken(text: string, length: number): string {
  return toHex(sha256(new TextEncoder().encode(text))).slice(0, length);
}

/**
 * A classic transaction as it is about to be made, before it exists as one. How long it stays valid
 * is a length of time, not a clock time, because the code must be the same when the plan is shown
 * and when it is run a little later.
 */
export interface ClassicPlan {
  /** The account whose transaction it is. */
  readonly source: string;
  /** The sequence number the transaction will use. */
  readonly sequence: string | bigint;
  /** Stroops per operation the transaction offers. */
  readonly fee: string;
  readonly lifetimeSeconds: number;
  readonly memo?: Memo;
  /** Every operation, each with its own source when it has one. */
  readonly operations: readonly xdr.Operation[];
}

/** The code for a classic plan: its source, sequence number, fee, validity, memo and every operation. */
export function classicPlanToken(plan: ClassicPlan, length = 8): string {
  const value = plan.memo?.value;
  const memo = [
    plan.memo?.type ?? "none",
    value instanceof Uint8Array ? toHex(value) : String(value ?? ""),
  ];
  return planToken(
    JSON.stringify([
      "classic-plan",
      plan.source,
      String(plan.sequence),
      plan.fee,
      plan.lifetimeSeconds,
      memo,
      plan.operations.map((o) => o.toXDR("base64")),
    ]),
    length,
  );
}

/**
 * The code for a payout that has no proposal yet: what will be paid and from where, never what
 * changes between two drafts of the same payment (the sequence number, the nonce, the time it was
 * drafted or ends). So the code one run prints confirms the same payment on the next run. A classic
 * payment's fee is part of it: the treasury pays it and the signers sign it.
 */
export function payoutPlanToken(p: Proposal, length = 12): string {
  const chunks = p.chunks.map(({ signable }) => {
    if (isSmartChunk(signable)) {
      return [signable.call, signable.ruleIds];
    }
    const tx = TransactionBuilder.fromXDR(signable.txXdr, signable.networkPassphrase);
    if (!("operations" in tx) || !("memo" in tx)) throw new Error("A payout is not a fee-bump");
    const memo = tx.memo.value;
    return [
      tx.fee,
      tx.memo.type,
      memo instanceof Uint8Array ? toHex(memo) : String(memo ?? ""),
      tx.operations,
    ];
  });
  return planToken(
    JSON.stringify(["payout-plan", p.network, p.kind, p.treasury, p.label ?? "", chunks]),
    length,
  );
}
