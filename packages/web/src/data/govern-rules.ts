import {
  plain,
  type RuleView,
  type SignerNames,
  type SignerRef,
  signerId,
  signerLabel,
  type TreasuryState,
  wholeTeamRules,
} from "@motion-carried/core";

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

const rulesOf = (state: TreasuryState): readonly RuleView[] =>
  "rules" in state ? state.rules : [];

const ruleText = (r: RuleView): string => {
  const ends = r.validUntil === null ? "never ends" : `ends at ledger ${r.validUntil}`;
  return `${r.id}: ${plain(r.name)} (${r.signers.length} signer${r.signers.length === 1 ? "" : "s"}, ${ends})`;
};

/** Every rule of the treasury, as a person picks one to give it an end or to remove it. */
export function allRuleRows(state: TreasuryState): GovernRuleRow[] {
  return rulesOf(state).map((r) => ({ id: r.id, text: ruleText(r) }));
}

/** The rules that carry a spending limit, with what it is now. */
export function limitRows(state: TreasuryState): GovernRuleRow[] {
  return rulesOf(state).flatMap((r) => {
    const limit = r.policies.find((p) => p.kind === "spending-limit");
    return limit && r.scope.kind === "call" ? [{ id: r.id, text: ruleText(r) }] : [];
  });
}

/** A signer of some rule, once, with the rules that carry it. */
export interface TeamSigner {
  readonly ref: SignerRef;
  /** The one label of the signer. */
  readonly label: string;
  readonly rules: readonly number[];
}

/** The signers of the treasury's rules, each once, with the one label every page gives them. */
export function teamSigners(state: TreasuryState, names: SignerNames): TeamSigner[] {
  const seen = new Map<string, { ref: SignerRef; rules: number[] }>();
  for (const r of rulesOf(state)) {
    for (const s of r.signers) {
      const id = signerId(s);
      const had = seen.get(id);
      if (had) had.rules.push(r.id);
      else seen.set(id, { ref: s, rules: [r.id] });
    }
  }
  return [...seen.values()].map((v) => ({
    ref: v.ref,
    label: plain(signerLabel(v.ref, names)),
    rules: v.rules,
  }));
}

/** The rules a new signer joins when no rule is named: those that carry the whole team, as the command line picks them. */
export function teamRuleRows(state: TreasuryState, treasury: string): GovernRuleRow[] {
  const rules = rulesOf(state);
  return wholeTeamRules(rules, treasury).map((r) => ({ id: r.id, text: ruleText(r) }));
}

/** The rules that have this signer, as the rows a person can name to remove it from some only. */
export function rowsHaving(state: TreasuryState, ref: SignerRef): GovernRuleRow[] {
  const id = signerId(ref);
  return rulesOf(state)
    .filter((r) => r.signers.some((x) => signerId(x) === id))
    .map((r) => ({ id: r.id, text: ruleText(r) }));
}

/** The approvals each rule needs now, for the rules with a plain threshold policy (the rows `governRows` lists). */
export const thresholdNow = (state: TreasuryState, rule: number): number | undefined => {
  const r = rulesOf(state).find((x) => x.id === rule);
  return r ? thresholdOf(r) : undefined;
};
