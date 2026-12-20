import { Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import type { Proposal } from "./model.js";

/**
 * What a proposal is for, in the one word a notification needs.
 * - payout: money leaves the treasury (a transfer, a batch payout, a classic payment).
 * - governance: the treasury's own rules or signers change.
 * - maintenance: anything else a classic treasury does (a trustline, a data entry, a bumped sequence).
 */
export type ProposalPurpose = "payout" | "governance" | "maintenance";

/** Most serious first. */
export const PROPOSAL_PURPOSES: readonly ProposalPurpose[] = [
  "governance",
  "payout",
  "maintenance",
];

const CLASSIC_PAYOUTS: ReadonlySet<string> = new Set([
  "payment",
  "pathPaymentStrictSend",
  "pathPaymentStrictReceive",
  "createAccount",
  "createClaimableBalance",
]);

/** The purpose of a classic transaction: governance when it touches signers or thresholds, else payout when it pays. */
function classicPurpose(txXdr: string, passphrase: string): ProposalPurpose {
  const tx = TransactionBuilder.fromXDR(txXdr, passphrase);
  if (!(tx instanceof Transaction)) return "maintenance";
  const types = tx.operations.map((o) => o.type);
  if (types.includes("setOptions")) return "governance";
  return types.some((t) => CLASSIC_PAYOUTS.has(t)) ? "payout" : "maintenance";
}

/**
 * A proposal's purpose, worked out from what its chunks do. A smart treasury's call on itself
 * (rule, signer and policy changes) is governance; any other call is a payout. The most serious
 * chunk decides: governance over payout over maintenance.
 */
export function purposeOf(p: Pick<Proposal, "kind" | "chunks" | "treasury">): ProposalPurpose {
  const found = new Set<ProposalPurpose>();
  for (const c of p.chunks) {
    const s = c.signable;
    if ("call" in s) found.add(s.call.contract === p.treasury ? "governance" : "payout");
    else if ("txXdr" in s) {
      try {
        found.add(classicPurpose(s.txXdr, s.networkPassphrase));
      } catch {
        found.add("maintenance");
      }
    }
  }
  for (const purpose of PROPOSAL_PURPOSES) if (found.has(purpose)) return purpose;
  return "maintenance";
}
