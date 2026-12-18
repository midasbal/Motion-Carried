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
