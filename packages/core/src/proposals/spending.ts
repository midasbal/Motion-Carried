import {
  checkPayoutFits,
  type FitResult,
  type Headroom,
  spendUnderRules,
  type UnitFormat,
} from "../accounts/headroom.js";
import { type SmartProposal, verifySmartProposal } from "../accounts/proposal.js";
import { hasLimit, type RuleView } from "../accounts/rules.js";
import type { HeadroomRecord } from "./model.js";

export interface SpendTotal {
  readonly ruleId: number;
  readonly token: string;
  readonly amount: bigint;
}

/** What a set of chunks spends under each rule, added over all chunks. */
export function spendingTotals(chunks: readonly SmartProposal[]): SpendTotal[] {
  const totals = new Map<string, SpendTotal>();
  for (const s of chunks) {
    const { contexts } = verifySmartProposal(s);
    for (const spend of spendUnderRules(contexts, s.ruleIds, s.account)) {
      const key = `${spend.ruleId}:${spend.token}`;
      totals.set(key, { ...spend, amount: (totals.get(key)?.amount ?? 0n) + spend.amount });
    }
  }
  return [...totals.values()];
}

export interface SpendingCheck {
  readonly ok: boolean;
  readonly records: readonly HeadroomRecord[];
  /** One plain sentence for every rule whose limit the payout would pass. */
  readonly problems: readonly { readonly ruleId: number; readonly fit: FitResult }[];
}

/**
 * The sentences that refuse a payout against the room under its limits. By default every payout
 * that does not fit the room now is refused. With `allowFitsLater`, one that would fit before the
 * approvals expire (at `expiryLedger`) is let through; one that fits only after that, or never in
 * one window, is still refused.
 */
export function spendingRefusals(
  problems: SpendingCheck["problems"],
  expiryLedger: number,
  allowFitsLater: boolean,
): string[] {
  const out: string[] = [];
  for (const x of problems) {
    const at = x.fit.fitsFromLedger;
    if (at !== null && at <= expiryLedger) {
      if (allowFitsLater) continue;
      out.push(
        `${x.fit.message} It would fit at ledger ${at}, before the approvals expire at ledger ${expiryLedger}, but a proposal is drafted only when it fits now. Draft it again after ledger ${at}, or pass allowFitsLater to draft it now and let it wait.`,
      );
    } else {
      out.push(x.fit.message);
    }
  }
  return out;
}

/**
 * Compare the whole of a payout with the live headroom of each limited rule. Budget is used
 * at authorization, so the check covers every chunk together: a payout that would stop partway
 * is refused up front.
 */
export function checkSpending(
  chunks: readonly SmartProposal[],
  rules: readonly RuleView[],
  headroom: Readonly<Record<number, Headroom>>,
  units: Readonly<Record<string, UnitFormat>> = {},
): SpendingCheck {
  const records: HeadroomRecord[] = [];
  const problems: { ruleId: number; fit: FitResult }[] = [];
  for (const t of spendingTotals(chunks)) {
    const rule = rules.find((r) => r.id === t.ruleId);
    const room = headroom[t.ruleId];
    if (!room || !rule || !hasLimit(rule)) continue;
    records.push({
      ruleId: t.ruleId,
      token: t.token,
      limit: room.limit.toString(),
      remaining: room.remaining.toString(),
      total: t.amount.toString(),
      ledger: room.ledger,
    });
    const fit = checkPayoutFits(room, t.amount, units[t.token] ?? {});
    if (!fit.fits) problems.push({ ruleId: t.ruleId, fit });
  }
  return { ok: problems.length === 0, records, problems };
}
