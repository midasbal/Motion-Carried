import { plain, type RuleView, type TreasuryState } from "@motion-carried/core";

export interface GovernRuleRow {
  readonly id: number;
  /** The rule as a person picks it: its number, its name and the approvals it needs now. */
  readonly text: string;
}

/** The approvals a rule needs now, when it is a plain threshold rule (a rule with no threshold policy has none to change). */
function thresholdOf(rule: RuleView): number | undefined {
  for (const p of rule.policies) if (p.kind === "threshold") return p.threshold;
  return undefined;
}

/** The rules of a smart treasury whose approvals can be changed here: those with a plain threshold policy. */
export function governRows(state: TreasuryState): GovernRuleRow[] {
  const rules = "rules" in state ? state.rules : [];
  return rules.flatMap((r) => {
    const now = thresholdOf(r);
    return now === undefined
      ? []
      : [
          {
            id: r.id,
            text: `${r.id}: ${plain(r.name)} (needs ${now} of ${r.signers.length} approval${now === 1 ? "" : "s"} now)`,
          },
        ];
  });
}
