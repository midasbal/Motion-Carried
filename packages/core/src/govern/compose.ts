// How a person's choices become governance operations: which rule, which signers, which number.
// The command line and the web app both call these, so a change is composed once. Every refusal
// is an `InputRefused` with the sentence the person reads.
import { StrKey } from "@stellar/stellar-sdk";
import { sha256 } from "../accounts/digest.js";
import { isGovernanceScope, type RuleView } from "../accounts/rules.js";
import { signerLabel } from "../accounts/signer-label.js";
import { type SignerRef, signerId } from "../accounts/signers.js";
import { toHex } from "../bytes.js";
import { InputRefused } from "../refused.js";
import { say, type Vocabulary } from "../vocabulary.js";
import { type GovernOp, ledgerAfterDays, type SmartGovernPlan } from "./smart.js";

/** A rule by name or number, refused when it is unknown or the name is ambiguous. */
export function ruleByToken(rules: readonly RuleView[], token: string): RuleView {
  const text = token.trim();
  if (/^\d+$/.test(text)) {
    const r = rules.find((x) => x.id === Number(text));
    if (!r) throw new InputRefused(`The treasury has no rule ${text}.`);
    return r;
  }
  const named = rules.filter((x) => x.name === text);
  if (named.length === 1) return named[0] as RuleView;
  if (named.length === 0) {
    throw new InputRefused(
      `The treasury has no rule named "${text}". Its rules: ${rules.map((r) => `${r.id} "${r.name}"`).join(", ")}.`,
    );
  }
  throw new InputRefused(
    `More than one rule is named "${text}" (${named.map((r) => r.id).join(", ")}): give the number.`,
  );
}

/** The rules a list of names or numbers points at, each once, in the order given; undefined when none were named. */
export function rulesFrom(
  rules: readonly RuleView[],
  tokens: readonly string[] | undefined,
): RuleView[] | undefined {
  if (!tokens || tokens.length === 0) return undefined;
  const out: RuleView[] = [];
  for (const t of tokens) {
    const r = ruleByToken(rules, t);
    if (!out.some((x) => x.id === r.id)) out.push(r);
  }
  return out;
}

/** `RULE=N` items: the approvals a rule needs after the change. */
export function thresholdOps(
  rules: readonly RuleView[],
  items: readonly string[] | undefined,
  vocabulary: Vocabulary = "command-line",
): GovernOp[] {
  return (items ?? []).map((item) => {
    const m = /^(.+)=(\d+)$/.exec(item.trim());
    if (!m) {
      throw new InputRefused(
        say(
          vocabulary,
          `"${item}" is not RULE=N: write the rule (a name or number) and the approvals it needs after the change, for example --threshold governance=3.`,
          `"${item}" is not a rule and a number of approvals: give each rule its number of approvals in "Approvals a rule needs after the change".`,
        ),
      );
    }
    return {
      kind: "set-threshold",
      ruleId: ruleByToken(rules, m[1] as string).id,
      threshold: Number(m[2]),
    };
  });
}

/** The rules that carry every signer of the rules that govern the treasury itself (the team), setup rule 0 left out. */
export function wholeTeamRules(rules: readonly RuleView[], account: string): RuleView[] {
  const team = new Map<string, SignerRef>();
  for (const r of rules) {
    if (!isGovernanceScope(r.scope, account) || r.id === 0) continue;
    for (const s of r.signers) team.set(signerId(s), s);
  }
  return rules.filter((r) => {
    if (r.id === 0 && r.scope.kind === "default") return false;
    const has = new Set(r.signers.map(signerId));
    return [...team.keys()].every((id) => has.has(id));
  });
}

/** A classic multisig account as one signer: a delegated signer of that G address. */
export function classicSignerCheck(g: string): void {
  if (!StrKey.isValidEd25519PublicKey(g)) {
    throw new InputRefused(`"${g}" is not a G address: --signer-classic takes a classic account.`);
  }
}

/** Add signers: to the rules named, or to every rule that carries the whole team; then any new thresholds. */
export function composeAddSigner(input: {
  readonly rules: readonly RuleView[];
  readonly treasury: string;
  readonly signers: readonly SignerRef[];
  readonly ruleTokens?: readonly string[];
  readonly thresholds?: readonly string[];
  readonly vocabulary?: Vocabulary;
}): GovernOp[] {
  const vocabulary = input.vocabulary ?? "command-line";
  const chosen = rulesFrom(input.rules, input.ruleTokens);
  const targets = chosen ?? wholeTeamRules(input.rules, input.treasury);
  if (targets.length === 0) {
    throw new InputRefused(
      say(
        vocabulary,
        "No rule carries the whole team, so there is no default. Name the rules with --rule.",
        "No rule carries the whole team, so there is no default. Tick the rules the signer joins.",
      ),
    );
  }
  const ops: GovernOp[] = targets.map((r) => ({
    kind: "add-signer",
    ruleId: r.id,
    signers: input.signers,
  }));
  return [...ops, ...thresholdOps(input.rules, input.thresholds, vocabulary)];
}

/** Remove signers from the rules named, or from every rule that has them; then any lowered thresholds. */
export function composeRemoveSigner(input: {
  readonly rules: readonly RuleView[];
  readonly signers: readonly SignerRef[];
  readonly ruleTokens?: readonly string[];
  readonly thresholds?: readonly string[];
  readonly vocabulary?: Vocabulary;
}): GovernOp[] {
  const chosen = rulesFrom(input.rules, input.ruleTokens);
  const ops: GovernOp[] = [];
  for (const s of input.signers) {
    const where = (chosen ?? input.rules).filter((r) =>
      r.signers.some((x) => signerId(x) === signerId(s)),
    );
    if (where.length === 0) {
      throw new InputRefused(
        `That signer is not on ${chosen ? "the rules you named" : "any rule of the treasury"}.`,
      );
    }
    for (const r of where) ops.push({ kind: "remove-signer", ruleId: r.id, signer: s });
  }
  return [...ops, ...thresholdOps(input.rules, input.thresholds, input.vocabulary)];
}

/** The refusal for a change that names no rule: the flag on the command line, the choice on a page. */
const NAME_THE_RULE = (vocabulary: Vocabulary): string =>
  say(vocabulary, "Name the rule with --rule NAME_OR_ID.", "Choose the rule.");

/** Set how many approvals the rules named need. */
export function composeThreshold(input: {
  readonly rules: readonly RuleView[];
  readonly ruleTokens?: readonly string[];
  readonly to?: number;
  readonly vocabulary?: Vocabulary;
}): GovernOp[] {
  const vocabulary = input.vocabulary ?? "command-line";
  if (input.to === undefined)
    throw new InputRefused(
      say(
        vocabulary,
        "Say the new number of approvals with --to N.",
        "Say the new number of approvals.",
      ),
    );
  const chosen = rulesFrom(input.rules, input.ruleTokens);
  if (!chosen) throw new InputRefused(NAME_THE_RULE(vocabulary));
  return chosen.map((r) => ({
    kind: "set-threshold",
    ruleId: r.id,
    threshold: input.to as number,
  }));
}

/** Set the spending limit of the rules named, in whole units of each rule's token. */
export async function composeLimit(input: {
  readonly rules: readonly RuleView[];
  readonly ruleTokens?: readonly string[];
  readonly amount?: string;
  readonly decimalsOf: (token: string) => Promise<number | undefined>;
  readonly parseAmount: (text: string, decimals: number) => bigint;
  readonly vocabulary?: Vocabulary;
}): Promise<GovernOp[]> {
  const vocabulary = input.vocabulary ?? "command-line";
  if (!input.amount)
    throw new InputRefused(
      say(
        vocabulary,
        "Say the new limit with --amount AMOUNT (whole units).",
        "Say the new limit, in whole units.",
      ),
    );
  const chosen = rulesFrom(input.rules, input.ruleTokens);
  if (!chosen) throw new InputRefused(NAME_THE_RULE(vocabulary));
  const ops: GovernOp[] = [];
  for (const r of chosen) {
    const token = r.scope.kind === "call" ? r.scope.contract : undefined;
    if (!token) throw new InputRefused(`${r.name} is not tied to one token, so it has no limit.`);
    const decimals = await input.decimalsOf(token);
    if (decimals === undefined) {
      throw new InputRefused(
        `The token of rule ${r.id} did not report its decimals, so the amount cannot be written.`,
      );
    }
    ops.push({ kind: "set-limit", ruleId: r.id, limit: input.parseAmount(input.amount, decimals) });
  }
  return ops;
}

/** Set, renew or remove the end of the rules named. */
export function composeExpiry(input: {
  readonly rules: readonly RuleView[];
  /** The ledger the treasury was read at; a day count is counted from it. */
  readonly ledger: number;
  readonly ruleTokens?: readonly string[];
  readonly untilDays?: number;
  readonly untilLedger?: number;
  readonly none?: boolean;
  readonly vocabulary?: Vocabulary;
}): GovernOp[] {
  const vocabulary = input.vocabulary ?? "command-line";
  const given = [input.untilDays, input.untilLedger, input.none].filter((x) => x !== undefined);
  if (given.length !== 1) {
    throw new InputRefused(
      say(
        vocabulary,
        "Give exactly one of --until-days N, --until-ledger N or --none.",
        "Give exactly one of a number of days, an end ledger, or no end.",
      ),
    );
  }
  const chosen = rulesFrom(input.rules, input.ruleTokens);
  if (!chosen) throw new InputRefused(NAME_THE_RULE(vocabulary));
  const ledger =
    input.none === true
      ? null
      : input.untilLedger !== undefined
        ? input.untilLedger
        : ledgerAfterDays(input.ledger, input.untilDays as number);
  return chosen.map((r) => ({ kind: "set-expiry", ruleId: r.id, ledger }));
}

/** Remove the rules named. */
export function composeRemoveRule(input: {
  readonly rules: readonly RuleView[];
  readonly ruleTokens?: readonly string[];
  readonly vocabulary?: Vocabulary;
}): GovernOp[] {
  const chosen = rulesFrom(input.rules, input.ruleTokens);
  if (!chosen) throw new InputRefused(NAME_THE_RULE(input.vocabulary ?? "command-line"));
  return chosen.map((r) => ({ kind: "remove-rule", ruleId: r.id }));
}

/**
 * How a signer is written on a screen: the whole address, and a name when the person has one for
 * it (`named` by signer id, `byAddress` by G address, for example a keystore on this machine).
 */
export function signerLabeller(
  byAddress: ReadonlyMap<string, string>,
  named: ReadonlyMap<string, string>,
) {
  return (s: SignerRef): string =>
    signerLabel(s, { byAddress: (a) => byAddress.get(a), byId: named });
}

const jsonSafe = (_k: string, v: unknown): unknown =>
  typeof v === "bigint" ? v.toString() : v instanceof Uint8Array ? toHex(v) : v;

/**
 * The id of a change before any proposal exists (a proposal's own id covers a nonce nobody can know
 * in advance): a digest of the treasury, the rule that authorizes it and every call with its effect.
 * A person types it to confirm; a script reads it from --dry-run --json and names it with --expect.
 */
export function changeIdOf(plan: SmartGovernPlan): string {
  const text = JSON.stringify(
    { account: plan.account, via: plan.via, steps: plan.steps.map((s) => [s.summary, s.effects]) },
    jsonSafe,
  );
  return toHex(sha256(new TextEncoder().encode(text))).slice(0, 12);
}
