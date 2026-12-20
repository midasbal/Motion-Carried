import { approvalsRequired, type RuleView, ruleLabel } from "./rules.js";

/** A change that leaves a rule easier to satisfy than it was. */
export interface WeakeningFinding {
  readonly ruleId: number;
  readonly severity: "warning";
  readonly code: string;
  readonly message: string;
}

const plural = (n: number, one: string): string => `${n} ${n === 1 ? one : `${one}s`}`;

const byId = (rules: readonly RuleView[], id: number): RuleView | undefined =>
  rules.find((r) => r.id === id);

const limitOf = (r: RuleView): bigint | undefined =>
  r.policies.find((p) => p.kind === "spending-limit")?.limit;

/** Strict N of N rules that gain a signer without a higher threshold become weaker, and a rule that comes down to one approval. */
export function thresholdDrift(
  before: readonly RuleView[],
  after: readonly RuleView[],
): WeakeningFinding[] {
  const out: WeakeningFinding[] = [];
  for (const a of after) {
    const b = byId(before, a.id);
    if (!b) continue;
    const nb = approvalsRequired(b);
    const na = approvalsRequired(a);
    if (nb === null || na === null) continue;
    if (a.signers.length > b.signers.length && nb === b.signers.length && na < a.signers.length) {
      out.push({
        ruleId: a.id,
        severity: "warning",
        code: "threshold-not-raised",
        message: `${ruleLabel(a)} needed every one of its ${plural(b.signers.length, "signer")} and now needs ${na} of ${a.signers.length}: the approval count did not rise with the new signer.`,
      });
    }
    if (na === 1 && a.signers.length > 1 && nb !== 1) {
      out.push({
        ruleId: a.id,
        severity: "warning",
        code: "single-approval",
        message: `${ruleLabel(a)} would need only 1 approval of its ${a.signers.length} signers: any one of them could act alone under it.`,
      });
    }
  }
  return out;
}

/** A higher spending limit, or an end date removed: the rule can then do more, or for longer, than before. */
export function looseningFindings(
  before: readonly RuleView[],
  after: readonly RuleView[],
  /** An amount of the token the rule limits, in words. */
  amountText: (rule: RuleView, amount: bigint) => string,
): WeakeningFinding[] {
  const out: WeakeningFinding[] = [];
  for (const a of after) {
    const b = byId(before, a.id);
    if (!b) continue;
    const was = limitOf(b);
    const now = limitOf(a);
    if (was !== undefined && now !== undefined && now > was) {
      out.push({
        ruleId: a.id,
        severity: "warning",
        code: "spending-limit-raised",
        message: `${ruleLabel(a)} would allow ${amountText(a, now)} per period where it allows ${amountText(b, was)} now: its approvers could move more.`,
      });
    }
    if (b.validUntil !== null && a.validUntil === null) {
      out.push({
        ruleId: a.id,
        severity: "warning",
        code: "rule-end-cleared",
        message: `${ruleLabel(a)} would never end: it ends at ledger ${b.validUntil} now, so its signers would keep its power for good.`,
      });
    }
  }
  return out;
}
