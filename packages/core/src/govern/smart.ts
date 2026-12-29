// Changing a smart treasury's signers, thresholds, limits and rules as a proposal: the plan that
// orders the calls so every state in between is safe, the rules after every step, the findings, and
// what the change does to the proposals that are open. Nothing here signs or sends anything.

import type { rpc, xdr } from "@stellar/stellar-sdk";
import { projectRules, ruleUnusable } from "../accounts/decode-governance.js";
import { type Effect, signerConcern } from "../accounts/decode-support.js";
import { policiesMap } from "../accounts/deploy.js";
import {
  formatUnits,
  type Headroom,
  headroomWithLimit,
  type UnitFormat,
} from "../accounts/headroom.js";
import {
  type Finding,
  lintRules,
  MAX_SIGNERS_PER_RULE,
  MAX_SPENDING_LIMIT,
} from "../accounts/linter.js";
import { addressesBehind, peopleBehind, peopleText } from "../accounts/one-person.js";
import { outOfOrderRisks } from "../accounts/order-safety.js";
import { productContracts } from "../accounts/policy-reach.js";
import type { SmartCall } from "../accounts/proposal.js";
import {
  approvalsRequired,
  isGovernanceScope,
  type PolicyDirectory,
  type RuleView,
  ruleLabel,
  scopeScVal,
} from "../accounts/rules.js";
import { signerLabel } from "../accounts/signer-label.js";
import { type SignerRef, signerId, signerScVal } from "../accounts/signers.js";
import { thresholdDrift } from "../accounts/weakening.js";
import { readContract } from "../chain.js";
import type { NetworkConfig } from "../network.js";
import { unsignedWarning } from "../orders/describe.js";
import { type NewOrder, orderCreateProblems, orderRuleOf } from "../orders/plan.js";
import { orderParamsScVal } from "../orders/terms.js";
import type { Proposal } from "../proposals/model.js";
import type { SmartState } from "../proposals/revalidate.js";
import { address, i128, scMap, sym, u32, vec, voidVal, xdrString } from "../scval.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import { say, type Vocabulary } from "../vocabulary.js";
import { IMPACT_CUT, impactOnProposals } from "./impact.js";
import type { GovernFinding, ImpactReport } from "./types.js";

/** One change a person asks for. The planner turns a set of these into ordered calls. */
export type GovernOp =
  | { readonly kind: "add-signer"; readonly ruleId: number; readonly signers: readonly SignerRef[] }
  | { readonly kind: "remove-signer"; readonly ruleId: number; readonly signer: SignerRef }
  | { readonly kind: "set-threshold"; readonly ruleId: number; readonly threshold: number }
  | { readonly kind: "set-limit"; readonly ruleId: number; readonly limit: bigint }
  /** `ledger` is the last ledger the rule is valid for; null removes the end. */
  | { readonly kind: "set-expiry"; readonly ruleId: number; readonly ledger: number | null }
  | { readonly kind: "remove-rule"; readonly ruleId: number }
  /**
   * Create a standing order: a new rule with no signers whose only policy is the order policy.
   * `ruleId` is a placeholder (the account numbers the rule when it is created).
   */
  | ({ readonly kind: "add-order"; readonly ruleId: number } & NewOrder);

/** The placeholder rule number of a rule that does not exist yet. */
export const NEW_RULE_ID = -1;

/** A change that cannot be made, with every reason, so a person fixes them all at once. */
export class GovernRefused extends Error {
  readonly reasons: readonly string[];
  constructor(reasons: readonly string[]) {
    super(
      `This change is refused:\n${reasons.map((r) => `- ${r}`).join("\n")}\nNothing was created.`,
    );
    this.name = "GovernRefused";
    this.reasons = reasons;
  }
}

export interface SmartGovernInput {
  readonly account: string;
  /** The treasury as it is now (rules, ledger, code hash). */
  readonly state: SmartState;
  readonly ops: readonly GovernOp[];
  /** The open proposals of the treasury, for the impact report. Omit when the pool could not be read. */
  readonly proposals?: readonly Proposal[];
  /** Why the open proposals could not be read, when `proposals` is absent. */
  readonly proposalsUnavailable?: string;
  /** The treasury has more open proposals than were read: the rest are not judged, and the report says so. */
  readonly proposalsCut?: boolean;
  /** The batch contracts the rules are scoped to, so the linter judges a batch rule rightly. */
  readonly batchContracts?: readonly string[];
  /** The rule that authorizes every call (default: the strictest governance rule that stays). */
  readonly via?: number;
  /** Token units by contract, to write a limit in whole units. */
  readonly units?: Readonly<Record<string, UnitFormat>>;
  readonly policies?: PolicyDirectory;
  /** The network's longest time to keep a stored entry (state archival settings), for the lifetime limit of a new order. */
  readonly maxEntryTtl?: number;
  /** Whose words the hints use: the command line's flags (default) or a page's fields. */
  readonly vocabulary?: Vocabulary;
}

/** One call of the proposal, one chunk. */
export interface GovernStep {
  readonly op: GovernOp;
  /** What this call does, in plain words, without addresses it would have to shorten. */
  readonly summary: string;
  /** What it does to the rules: the list the decode of the same call produces. */
  readonly effects: readonly Effect[];
  /** The rules after this call (and every call before it). */
  readonly rulesAfter: readonly RuleView[];
}

export interface SmartGovernPlan {
  readonly account: string;
  /** The rule that authorizes every call of the proposal. */
  readonly via: number;
  readonly before: readonly RuleView[];
  readonly after: readonly RuleView[];
  /** In the order they will run, one chunk each. */
  readonly steps: readonly GovernStep[];
  /** True when the order differs from the order the changes were given in. */
  readonly reordered: boolean;
  readonly findings: readonly GovernFinding[];
  /** Linter findings on the rules after the change that were not there before (warnings and errors). */
  readonly lint: readonly Finding[];
  readonly impact: ImpactReport;
  /** The proposal must be confirmed by typing its id on a terminal: no --yes, no --expect. */
  readonly critical: boolean;
}

// ---------------------------------------------------------------- reading the rules

const ruleById = (rules: readonly RuleView[], id: number): RuleView | undefined =>
  rules.find((r) => r.id === id);

const ledgerOf = (state: SmartState): number => state.ledger;

const usable = (r: RuleView, ledger: number, account: string): boolean =>
  ruleUnusable(r, ledger, isGovernanceScope(r.scope, account) ? account : undefined) === undefined;

const thresholdPolicyOf = (r: RuleView) => r.policies.filter((p) => p.kind === "threshold");

// ---------------------------------------------------------------- one change as effects

/** What one change does, as the effects the decode of its call produces. Throws on a change that cannot be made. */
function effectsOf(op: GovernOp, rules: readonly RuleView[], policies: PolicyDirectory): Effect[] {
  if (op.kind === "add-order") return [{ kind: "add-rule", rule: orderRuleOf(op, NEW_RULE_ID) }];
  const rule = ruleById(rules, op.ruleId);
  if (!rule) throw new GovernRefused([`The treasury has no rule ${op.ruleId}.`]);
  switch (op.kind) {
    case "add-signer":
      return op.signers.map((signer) => ({ kind: "add-signer", ruleId: rule.id, signer }));
    case "remove-signer": {
      const at = rule.signers.findIndex((s) => signerId(s) === signerId(op.signer));
      const id = at >= 0 ? rule.signerIds?.[at] : undefined;
      if (id === undefined) {
        throw new GovernRefused([
          `The treasury did not report a signer number for that signer on ${ruleLabel(rule)}, so it cannot be named for removal.`,
        ]);
      }
      return [{ kind: "remove-signer", ruleId: rule.id, signerRegistryId: id }];
    }
    case "set-threshold": {
      const p = thresholdPolicyOf(rule)[0];
      if (!p) throw new GovernRefused([`${ruleLabel(rule)} has no approval threshold to change.`]);
      return [
        { kind: "set-threshold", ruleId: rule.id, policy: p.address, threshold: op.threshold },
      ];
    }
    case "set-limit": {
      const p = rule.policies.find((x) => x.kind === "spending-limit");
      return [
        {
          kind: "set-limit",
          ruleId: rule.id,
          policy: p?.address ?? policies.spendingLimit,
          limit: op.limit,
        },
      ];
    }
    case "set-expiry":
      return [{ kind: "set-expiry", ruleId: rule.id, ledger: op.ledger }];
    case "remove-rule":
      return [{ kind: "remove-rule", ruleId: rule.id }];
  }
}

/** The words for one change. */
export function describeOp(
  op: GovernOp,
  rules: readonly RuleView[],
  label: (s: SignerRef) => string,
  ledger: number,
  units: Readonly<Record<string, UnitFormat>> = {},
): string {
  if (op.kind === "add-order") {
    const unit = units[op.token];
    const amount = unit ? formatUnits(op.terms.amount, unit) : `${op.terms.amount} base units`;
    return `Create a standing order "${op.name}": ${op.terms.payments} payment${op.terms.payments === 1 ? "" : "s"} of ${amount} to ${op.terms.payee}`;
  }
  const rule = ruleById(rules, op.ruleId);
  const r = rule ? ruleLabel(rule) : `rule ${op.ruleId}`;
  switch (op.kind) {
    case "add-signer":
      return `Add ${op.signers.map(label).join(", ")} to ${r}`;
    case "remove-signer":
      return `Remove ${label(op.signer)} from ${r}`;
    case "set-threshold":
      return `Set the approvals ${r} needs to ${op.threshold}`;
    case "set-limit": {
      const token = rule?.scope.kind === "call" ? rule.scope.contract : undefined;
      const unit = token ? units[token] : undefined;
      return `Set the spending limit of ${r} to ${unit ? formatUnits(op.limit, unit) : `${op.limit} base units`} per period`;
    }
    case "set-expiry":
      return op.ledger === null
        ? `Remove the end of ${r} (it will not expire)`
        : `Set the end of ${r} to ledger ${op.ledger} (${ledgerDelay(op.ledger, ledger)})`;
    case "remove-rule":
      return `Remove ${r}`;
  }
}

const ledgerDelay = (target: number, now: number): string => {
  const days = ((target - now) * 5) / 86400;
  return days >= 1.5
    ? `about ${days.toFixed(1)} days from now`
    : `about ${(((target - now) * 5) / 3600).toFixed(1)} hours from now`;
};

// ---------------------------------------------------------------- checking the changes one by one

function validate(
  ops: readonly GovernOp[],
  state: SmartState,
  label: (s: SignerRef) => string,
  account: string,
  maxEntryTtl: number | undefined,
  batchContracts: readonly string[] = [],
): string[] {
  const out: string[] = [];
  const rules = state.rules;
  const contracts = { policies: productContracts(rules), batches: batchContracts };
  const seen = new Set<string>();
  const addedTo = new Map<number, Set<string>>();
  const removedFrom = new Map<number, Set<string>>();
  for (const op of ops) {
    if (op.kind === "add-order") {
      out.push(...orderCreateProblems(op, state, account, maxEntryTtl, contracts));
      if (rules.some((r) => r.name === op.name)) {
        out.push(
          `A rule named "${op.name}" already exists. Rule names must be unique: choose another name.`,
        );
      }
      if (ops.filter((o) => o.kind === "add-order" && o.name === op.name).length > 1) {
        out.push(`Two of the new orders are named "${op.name}".`);
      }
      continue;
    }
    const rule = ruleById(rules, op.ruleId);
    if (!rule) {
      out.push(`The treasury has no rule ${op.ruleId}.`);
      continue;
    }
    const name = ruleLabel(rule);
    switch (op.kind) {
      case "add-signer": {
        if (op.signers.length === 0) out.push(`Name the signer to add to ${name}.`);
        for (const s of op.signers) {
          const id = signerId(s);
          if (rule.signers.some((x) => signerId(x) === id)) {
            out.push(`${label(s)} is already a signer of ${name}.`);
          }
          const set = addedTo.get(rule.id) ?? new Set<string>();
          if (set.has(id)) out.push(`${label(s)} is listed twice for ${name}.`);
          set.add(id);
          addedTo.set(rule.id, set);
        }
        break;
      }
      case "remove-signer": {
        const id = signerId(op.signer);
        if (!rule.signers.some((x) => signerId(x) === id)) {
          out.push(`${label(op.signer)} is not a signer of ${name}.`);
        }
        const set = removedFrom.get(rule.id) ?? new Set<string>();
        if (set.has(id)) out.push(`${label(op.signer)} is listed twice for removal from ${name}.`);
        set.add(id);
        removedFrom.set(rule.id, set);
        break;
      }
      case "set-threshold": {
        if (!Number.isInteger(op.threshold) || op.threshold < 1 || op.threshold > 4_294_967_295) {
          out.push(`${op.threshold} is not a whole number of approvals from 1 up.`);
        }
        if (rule.policies.some((p) => p.kind === "weighted-threshold" || p.kind === "unknown")) {
          out.push(
            `${name} uses a weighted or unrecognized policy: this product changes the approvals of a plain threshold rule only, not a rule's weights.`,
          );
        } else if (thresholdPolicyOf(rule).length !== 1) {
          out.push(`${name} has no single approval threshold to change.`);
        }
        if (thresholdPolicyOf(rule)[0]?.threshold === op.threshold) {
          out.push(`${name} already needs ${op.threshold} approvals: nothing to change.`);
        }
        if (seen.has(`threshold:${rule.id}`)) out.push(`The threshold of ${name} is set twice.`);
        seen.add(`threshold:${rule.id}`);
        break;
      }
      case "set-limit": {
        const limits = rule.policies.filter((p) => p.kind === "spending-limit");
        if (limits.length !== 1) {
          out.push(
            `${name} has no spending limit to change. Adding or removing a limit is not done here.`,
          );
        }
        if (op.limit <= 0n || op.limit > MAX_SPENDING_LIMIT) {
          out.push("A spending limit must be more than zero and fit a token amount.");
        }
        if (limits[0]?.limit === op.limit) {
          out.push(`${name} already has that limit: nothing to change.`);
        }
        if (seen.has(`limit:${rule.id}`)) out.push(`The limit of ${name} is set twice.`);
        seen.add(`limit:${rule.id}`);
        break;
      }
      case "set-expiry": {
        if (op.ledger !== null && (!Number.isInteger(op.ledger) || op.ledger <= state.ledger)) {
          out.push(
            `Ledger ${op.ledger} is not after the current ledger (${state.ledger}): the rule would end at once.`,
          );
        }
        if (op.ledger !== null && op.ledger > 4_294_967_295) {
          out.push(`Ledger ${op.ledger} is beyond the last ledger a rule can name.`);
        }
        if (rule.validUntil === op.ledger) {
          out.push(`${name} already has that end: nothing to change.`);
        }
        if (seen.has(`expiry:${rule.id}`)) out.push(`The end of ${name} is set twice.`);
        seen.add(`expiry:${rule.id}`);
        break;
      }
      case "remove-rule": {
        if (seen.has(`remove:${rule.id}`)) out.push(`${name} is removed twice.`);
        seen.add(`remove:${rule.id}`);
        break;
      }
    }
  }
  for (const [ruleId, added] of addedTo) {
    const rule = ruleById(rules, ruleId);
    const removed = removedFrom.get(ruleId);
    if (!rule) continue;
    for (const id of added) {
      if (removed?.has(id)) {
        out.push(`A signer is both added to and removed from ${ruleLabel(rule)} in one change.`);
      }
    }
    const total = rule.signers.length + added.size - (removed?.size ?? 0);
    if (total > MAX_SIGNERS_PER_RULE) {
      out.push(
        `${ruleLabel(rule)} would have ${total} signers; a rule holds at most ${MAX_SIGNERS_PER_RULE}.`,
      );
    }
  }
  for (const [ruleId, removed] of removedFrom) {
    const rule = ruleById(rules, ruleId);
    if (!rule) continue;
    const added = addedTo.get(ruleId)?.size ?? 0;
    if (rule.signers.length - removed.size + added < 1) {
      out.push(
        `That would remove the last signer of ${ruleLabel(rule)}. Remove the rule instead (govern remove-rule), or add a replacement first.`,
      );
    }
  }
  return out;
}

// ---------------------------------------------------------------- safety of a state

/**
 * Why a state between two calls (or after the last) is not safe to stand in, or an empty list.
 * `via` is the rule that authorizes the calls still to come. A rule that worked at the start must
 * still work unless the change removes it, and the authorizing rule must not need more approvals
 * than it needed when the proposal was approved, or the calls after the first would wait for
 * approvals nobody has given.
 */
function unsafeBecause(
  account: string,
  rules: readonly RuleView[],
  start: readonly RuleView[],
  removed: ReadonlySet<number>,
  ledger: number,
  via: number,
  more: boolean,
): Unsafe[] {
  const out: Unsafe[] = [];
  for (const r of start) {
    if (removed.has(r.id) || !usable(r, ledger, account)) continue;
    const now = ruleById(rules, r.id);
    if (!now) {
      out.push({ ruleId: r.id, text: `${ruleLabel(r)} is gone` });
      continue;
    }
    const why = ruleUnusable(
      now,
      ledger,
      isGovernanceScope(now.scope, account) ? account : undefined,
    );
    if (why)
      out.push({ ruleId: r.id, text: `${ruleLabel(now)} could not authorize anything: ${why}` });
  }
  if (more) {
    const was = ruleById(start, via);
    const now = ruleById(rules, via);
    if (!now || !usable(now, ledger, account)) {
      out.push({
        ruleId: via,
        text: `the rule that authorizes the rest of the change (rule ${via}) stops working`,
      });
    } else if (was) {
      const a = approvalsRequired(was);
      const b = approvalsRequired(now);
      if (a !== null && b !== null && b > a) {
        out.push({
          ruleId: via,
          text: `the rule that authorizes the rest of the change (${ruleLabel(now)}) would need ${b} approvals instead of ${a}`,
        });
      }
    }
  }
  return out;
}

/** A state that is not safe to stand in, and the rule it is about (so a hint can name the flag that fixes it). */
interface Unsafe {
  readonly ruleId: number;
  readonly text: string;
}

// ---------------------------------------------------------------- ordering

/** The order a person would choose: renew, lower, add, raise, adjust limits, then remove. */
function priority(op: GovernOp, rules: readonly RuleView[]): number {
  const rule = ruleById(rules, op.ruleId);
  switch (op.kind) {
    case "set-expiry": {
      const extends_ =
        op.ledger === null ||
        (rule?.validUntil !== null &&
          rule?.validUntil !== undefined &&
          op.ledger >= rule.validUntil);
      return extends_ ? 0 : 6;
    }
    case "set-threshold": {
      const now = rule ? thresholdPolicyOf(rule)[0]?.threshold : undefined;
      return now !== undefined && op.threshold > now ? 3 : 1;
    }
    case "add-signer":
      return 2;
    case "set-limit":
      return 4;
    case "remove-signer":
      return 5;
    case "remove-rule":
      return 7;
    case "add-order":
      return 4;
  }
}

function* permutations<T>(items: readonly T[]): Generator<T[]> {
  if (items.length <= 1) {
    yield [...items];
    return;
  }
  for (let i = 0; i < items.length; i++) {
    const rest = [...items.slice(0, i), ...items.slice(i + 1)];
    for (const p of permutations(rest)) yield [items[i] as T, ...p];
  }
}

const MAX_PERMUTED = 6;

interface Walk {
  readonly steps: GovernStep[];
  readonly problems: Unsafe[];
}

/** Run the changes in this order and collect what is unsafe in every state, and the steps. */
function walk(
  account: string,
  order: readonly GovernOp[],
  state: SmartState,
  via: number,
  label: (s: SignerRef) => string,
  policies: PolicyDirectory,
  units: Readonly<Record<string, UnitFormat>>,
): Walk {
  const removed = new Set(order.filter((o) => o.kind === "remove-rule").map((o) => o.ruleId));
  const steps: GovernStep[] = [];
  const problems: Unsafe[] = [];
  let rules: readonly RuleView[] = state.rules;
  order.forEach((op, i) => {
    const effects = effectsOf(op, rules, policies);
    const summary = describeOp(op, rules, label, state.ledger, units);
    rules = projectRules(rules, effects);
    steps.push({ op, summary, effects, rulesAfter: rules });
    const last = i === order.length - 1;
    for (const p of unsafeBecause(
      account,
      rules,
      state.rules,
      removed,
      ledgerOf(state),
      via,
      !last,
    )) {
      problems.push(last ? p : { ...p, text: `after "${summary}": ${p.text}` });
    }
  });
  return { steps, problems };
}

// ---------------------------------------------------------------- the authorizing rule

function chooseVia(
  state: SmartState,
  ops: readonly GovernOp[],
  account: string,
  want?: number,
): number {
  const removing = new Set(ops.filter((o) => o.kind === "remove-rule").map((o) => o.ruleId));
  const candidates = state.rules.filter(
    (r) => isGovernanceScope(r.scope, account) && usable(r, state.ledger, account),
  );
  if (want !== undefined) {
    const r = ruleById(state.rules, want);
    if (!r) throw new GovernRefused([`The treasury has no rule ${want} to authorize the change.`]);
    if (!candidates.some((c) => c.id === want)) {
      throw new GovernRefused([
        `${ruleLabel(r)} cannot authorize calls to the treasury itself (it is not a governance rule, or it has ended).`,
      ]);
    }
    return want;
  }
  if (candidates.length === 0) {
    throw new GovernRefused([
      "No rule can authorize changes to this treasury now (none is scoped to the treasury itself, or the ones that are have ended), so its signers, rules and policies cannot be changed at all.",
    ]);
  }
  const keep = candidates.filter((c) => !removing.has(c.id));
  const pool = keep.length > 0 ? keep : candidates;
  const named = pool.find((c) => c.name === "governance" && c.scope.kind === "call");
  if (named) return named.id;
  const strictest = [...pool].sort(
    (a, b) => (approvalsRequired(b) ?? 0) - (approvalsRequired(a) ?? 0) || a.id - b.id,
  )[0] as RuleView;
  return strictest.id;
}

// ---------------------------------------------------------------- findings on the result

const keyOf = (f: Finding): string => `${f.code}|${f.ruleIds.join(",")}`;

/** The shapes a treasury with standing orders must not have; creating an order refuses while any is present. */
export const ORDER_DEFENSE: ReadonlySet<string> = new Set([
  "order-unsigned-rule",
  "order-unread-rule",
  "order-two-policies",
  "order-policy-scope",
]);

/** Lint findings that refuse a change outright. */
const REFUSED_LINT: ReadonlySet<string> = new Set(["rule-reaches-policy", "unsigned-default"]);

const CRITICAL_LINT = new Set([
  "governance-ended",
  "governance-expiry-soon",
  "bootstrap-rule-weaker",
]);

/** Governance that ends with one key or with every key needed: one lost key then freezes the treasury. */
function oneKeyFromLoss(
  before: readonly RuleView[],
  after: readonly RuleView[],
  touched: ReadonlySet<number>,
  account: string,
  ledger: number,
): GovernFinding[] {
  const out: GovernFinding[] = [];
  const risky = (r: RuleView): string | undefined => {
    const need = approvalsRequired(r);
    if (need === null || !isGovernanceScope(r.scope, account) || !usable(r, ledger, account))
      return undefined;
    if (r.signers.length === 1) return "has a single signer";
    if (r.signers.length > 1 && need >= r.signers.length) {
      return `needs all ${r.signers.length} of its signers`;
    }
    return undefined;
  };
  for (const r of after) {
    const why = risky(r);
    if (!why) continue;
    const was = ruleById(before, r.id);
    if (was && risky(was) && !touched.has(r.id)) continue;
    out.push({
      code: "governance-one-key-from-loss",
      severity: "critical",
      message: `After this change governance ${ruleLabel(r)} ${why}. Losing one key would mean no signer can be replaced and no rule can change again${r.signers.length === 1 ? ", and that one key alone can do anything governance can" : ""}. Payouts under their own rules would go on. Add a signer or lower the threshold unless this is what you want.`,
    });
  }
  return out;
}

/**
 * A signer added to a rule that is one person with a signer already there (the same key as an
 * Ed25519 signer and as a delegated account) counts twice towards the rule's approvals. Critical
 * when one person alone then meets a threshold that names more than one approval.
 */
function sharedSignerFindings(
  ops: readonly GovernOp[],
  after: readonly RuleView[],
  label: (s: SignerRef) => string,
): GovernFinding[] {
  const out: GovernFinding[] = [];
  for (const rule of after) {
    const added = new Set(
      ops.flatMap((o) =>
        o.kind === "add-signer" && o.ruleId === rule.id ? o.signers.map(label) : [],
      ),
    );
    const threshold = approvalsRequired(rule);
    if (added.size === 0 || threshold === null) continue;
    const check = peopleBehind(
      rule.signers.map((s) => ({ label: label(s), addresses: addressesBehind(s) })),
      threshold,
    );
    const mine = check.shared.some((s) => s.labels.some((l) => added.has(l)));
    if (!mine || check.fewestPeople >= threshold) continue;
    out.push({
      code: "signers-share-address",
      severity: check.alone ? "critical" : "warning",
      message: `Rule ${ruleLabel(rule)}: ${peopleText(check, threshold)}`,
    });
  }
  return out;
}

// ---------------------------------------------------------------- the plan

/**
 * Plan a change of a smart treasury's rules: refuse what cannot be made, put the calls in an order
 * where every state in between is safe (lower a threshold before removing the signer that no
 * longer fits, add before remove, raise a threshold after adding, renew before anything else),
 * work out the rules after every call, the findings, and what it does to the open proposals.
 * Several calls cannot share one authorization (a transaction holds one operation), so each call
 * is one chunk of the proposal, run in order.
 */
export function planSmartGovernance(
  input: SmartGovernInput,
  label: (s: SignerRef) => string = (s) => signerLabel(s),
): SmartGovernPlan {
  const { state, account } = input;
  const policies = input.policies ?? {
    threshold: TESTNET_CONTRACTS.thresholdPolicy,
    weightedThreshold: TESTNET_CONTRACTS.weightedThresholdPolicy,
    spendingLimit: TESTNET_CONTRACTS.spendingLimitPolicy,
  };
  if (input.ops.length === 0) throw new GovernRefused(["There is nothing to change."]);
  const problems = validate(
    input.ops,
    state,
    label,
    account,
    input.maxEntryTtl,
    input.batchContracts,
  );
  if (problems.length > 0) throw new GovernRefused(problems);
  const via = chooseVia(state, input.ops, account, input.via);
  const removed = new Set(input.ops.filter((o) => o.kind === "remove-rule").map((o) => o.ruleId));
  if (removed.has(via)) {
    // The authorizing rule can only go last; it is the one being removed, so nothing may follow it.
    const others = state.rules.filter(
      (r) =>
        isGovernanceScope(r.scope, account) && usable(r, state.ledger, account) && r.id !== via,
    );
    if (others.length === 0) {
      throw new GovernRefused([
        `Rule ${via} is the only rule that can authorize changes to the treasury, and this removes it: the treasury could never be changed again.`,
      ]);
    }
  }

  // Order: the heuristic first, then every order if it is unsafe (a handful of changes at most).
  const given = [...input.ops];
  const heuristic = given
    .map((op, i) => ({ op, i, p: priority(op, state.rules) }))
    .sort((a, b) => a.p - b.p || a.i - b.i)
    .map((x) => x.op);
  const attempts: GovernOp[][] = [heuristic];
  if (given.length <= MAX_PERMUTED) attempts.push(...permutations(given));
  let chosen: Walk | undefined;
  let order: GovernOp[] = heuristic;
  let firstProblems: Unsafe[] = [];
  for (const attempt of attempts) {
    let w: Walk;
    try {
      w = walk(account, attempt, state, via, label, policies, input.units ?? {});
    } catch (e) {
      // An order that names a rule an earlier call removed is no order at all.
      if (e instanceof GovernRefused) {
        if (attempt === heuristic) firstProblems = e.reasons.map((text) => ({ ruleId: -1, text }));
        continue;
      }
      throw e;
    }
    if (attempt === heuristic) firstProblems = w.problems;
    if (w.problems.length === 0) {
      chosen = w;
      order = attempt;
      break;
    }
  }
  if (!chosen) {
    const final = [...new Set(firstProblems.map((p) => p.text))];
    throw new GovernRefused([
      ...final,
      ...hintsFor(
        new Set(firstProblems.map((p) => p.ruleId)),
        state.rules,
        input.vocabulary ?? "command-line",
      ),
      given.length > MAX_PERMUTED
        ? "No safe order was found among the usual ones."
        : "No order of these changes leaves every state between them safe.",
    ]);
  }
  const steps = chosen.steps;
  const afterRules = steps[steps.length - 1]?.rulesAfter ?? state.rules;
  // Governance must remain after the change.
  const govAfter = afterRules.filter(
    (r) => isGovernanceScope(r.scope, account) && usable(r, state.ledger, account),
  );
  const govBefore = state.rules.filter(
    (r) => isGovernanceScope(r.scope, account) && usable(r, state.ledger, account),
  );
  if (govBefore.length > 0 && govAfter.length === 0) {
    throw new GovernRefused([
      "LOCKOUT: after this change no rule could authorize calls to the treasury itself, so its signers, rules and policies could never be changed again. Keep or add a governance rule first.",
    ]);
  }

  const findings: GovernFinding[] = [];
  const touched = new Set(input.ops.map((o) => o.ruleId));
  findings.push(...oneKeyFromLoss(state.rules, afterRules, touched, account, state.ledger));
  for (const { ruleId, ...f } of thresholdDrift(state.rules, afterRules)) {
    const rule = ruleById(afterRules, ruleId);
    findings.push(
      f.code === "threshold-not-raised" && rule
        ? {
            ...f,
            message: say(
              input.vocabulary ?? "command-line",
              `${f.message} One lost key no longer stops this rule; add --threshold ${rule.id}=${rule.signers.length} if every signer must still agree.`,
              `${f.message} One lost key no longer stops this rule; set the approvals rule ${rule.id} needs to ${rule.signers.length} (in "Approvals a rule needs after the change") if every signer must still agree.`,
            ),
          }
        : f,
    );
  }
  for (const op of input.ops) {
    if (op.kind !== "add-signer") continue;
    for (const s of op.signers) {
      const concern = signerConcern(s);
      if (concern) {
        findings.push({
          code:
            concern.code === "unknown-verifier"
              ? "unknown-verifier-signer"
              : "contract-delegate-signer",
          severity: "critical",
          message: `The signer ${label(s)} is not an ordinary key: ${concern.why}`,
        });
      }
    }
  }
  for (const o of input.ops) {
    if (o.kind !== "add-order") continue;
    const unit = input.units?.[o.token] ?? state.units?.[o.token] ?? {};
    findings.push({
      code: "standing-order-unsigned",
      severity: "warning",
      message: unsignedWarning(o.terms, o.token, (n) => formatUnits(n, unit), state.rules, 5),
    });
  }
  for (const [i, why] of outOfOrderRisks(
    steps.map((st, i) => ({ index: i, effects: st.effects })),
    state.rules,
    state.ledger,
    account,
  )) {
    findings.push({
      code: "chunk-order",
      severity: "warning",
      message: `Call ${i + 1} ("${steps[i]?.summary}") is safe where it stands but unsafe out of order: ${why}. The chain does not enforce the order of the calls of a proposal; this product runs them in order and refuses to run one earlier, and every signer is shown this warning on that call.`,
    });
  }
  findings.push(...sharedSignerFindings(input.ops, afterRules, label));
  findings.push(...authorizerLeavesFindings(order, via, label));
  if (order.some((o, i) => o !== given[i])) {
    findings.push({
      code: "order-changed",
      severity: "info",
      message:
        "The calls run in a different order than you named them, so that every state in between is safe (renew, lower a threshold, add, raise a threshold, change a limit, then remove).",
    });
  }

  const ctxFor = (rules: readonly RuleView[]) =>
    lintRules(rules, {
      account,
      ledger: state.ledger,
      ...(state.closeTime === undefined ? {} : { closeTime: state.closeTime }),
      ...(input.batchContracts ? { batchContracts: input.batchContracts } : {}),
    });
  const was = new Set(ctxFor(state.rules).map(keyOf));
  const lint = ctxFor(afterRules).filter(
    (f) => f.severity !== "info" && f.code !== "no-governance" && !was.has(keyOf(f)),
  );
  if (input.ops.some((o) => o.kind === "add-order")) {
    // A treasury that would hold an order beside any of these cannot be made safe by reading a
    // warning: the proposal is not built at all.
    const defense = ctxFor(afterRules).filter((f) => ORDER_DEFENSE.has(f.code));
    if (defense.length > 0) throw new GovernRefused(defense.map((f) => f.message));
  }
  // A change that would leave a rule able to reach the policy contracts, or a rule no person
  // answers for, is not built at all: reading a warning cannot make it safe.
  const unsafe = lint.filter((f) => REFUSED_LINT.has(f.code));
  if (unsafe.length > 0) throw new GovernRefused(unsafe.map((f) => f.message));
  for (const f of lint) {
    findings.push({
      code: f.code,
      severity: f.severity === "error" || CRITICAL_LINT.has(f.code) ? "critical" : "warning",
      message: f.message,
    });
  }

  const spending = limitsAfter(state, steps, input.units);
  const after: SmartState = {
    ...state,
    rules: afterRules,
    ...(spending.headroom ? { headroom: spending.headroom } : {}),
  };
  const impact: ImpactReport = input.proposals
    ? impactOnProposals(input.proposals, state, after, [
        IMPACT_JUDGES,
        ...spending.notes,
        ...(input.proposalsCut ? [IMPACT_CUT] : []),
        IMPACT_NOT_JUDGED,
      ])
    : {
        items: [],
        caveats: [],
        unavailable: input.proposalsUnavailable ?? "the open proposals were not read",
      };

  for (const item of impact.items) {
    if (!item.lockout) continue;
    findings.push({
      code: "lockout-with-open-proposal",
      severity: "critical",
      message: `This change together with the open proposal ${item.label ?? item.proposalId} would leave no rule that can change the treasury itself, so its signers, rules and policies could never be changed again. Cancel that proposal first, or keep a governance rule that stays.`,
    });
  }

  return {
    account,
    via,
    before: state.rules,
    after: afterRules,
    steps,
    reordered: order.some((o, i) => o !== given[i]),
    findings,
    lint,
    impact,
    critical: findings.some((f) => f.severity === "critical"),
  };
}

const IMPACT_JUDGES =
  "Each open proposal is judged alone against the treasury as it will be once every call has run: whether its rules still exist, are in force and cover its calls, which approvals still count and how many its rules need, and whether its payouts fit the spending limit. A proposal approved under a rule that this change removes can never run; one that loses approvals needs them again.";

const IMPACT_NOT_JUDGED =
  "Not judged: open payouts that together pass a limit each of them fits alone, spending made before this change runs, and the balance of the treasury.";

/**
 * The spending room as the change leaves it, and one sentence for every limit it changes that says
 * which limit the open payouts are judged against. A rule whose room was not read cannot be judged
 * against its new limit, and the sentence says so.
 */
function limitsAfter(
  state: SmartState,
  steps: readonly GovernStep[],
  units: Readonly<Record<string, UnitFormat>> = {},
): { headroom: Readonly<Record<number, Headroom>> | undefined; notes: string[] } {
  const newLimits = new Map<number, bigint>();
  for (const e of steps.flatMap((s) => s.effects)) {
    if (e.kind === "set-limit") newLimits.set(e.ruleId, e.limit);
  }
  let headroom = state.headroom;
  const notes: string[] = [];
  for (const [ruleId, limit] of newLimits) {
    const rule = ruleById(state.rules, ruleId);
    const token = rule?.scope.kind === "call" ? rule.scope.contract : undefined;
    const unit = (token && (units[token] ?? state.units?.[token])) || {};
    const room = state.headroom?.[ruleId];
    if (!room) {
      notes.push(
        `The spending room of rule ${ruleId} was not read, so open payouts are not judged against the new limit of ${formatUnits(limit, unit)}.`,
      );
      continue;
    }
    headroom = { ...headroom, [ruleId]: headroomWithLimit(room, limit) };
    notes.push(
      `Spending limit of rule ${ruleId} judged as it would be after this change: ${formatUnits(limit, unit)} per ${room.periodLedgers} ledgers (now ${formatUnits(room.limit, unit)}); what the period already holds stays counted.`,
    );
  }
  return { headroom, notes };
}

/**
 * The calls run in order and each is signed by the rule that authorizes the change, as it stands
 * at that moment. A signer removed from that rule early stops counting for every call after it,
 * which the safe-state checks do not see (they count approvals, not who gives them).
 */
function authorizerLeavesFindings(
  order: readonly GovernOp[],
  via: number,
  label: (s: SignerRef) => string,
): GovernFinding[] {
  const out: GovernFinding[] = [];
  order.slice(0, -1).forEach((op, i) => {
    if (op.kind !== "remove-signer" || op.ruleId !== via) return;
    const later = order.length - 1 - i;
    out.push({
      code: "authorizer-leaves",
      severity: "info",
      message: `Call ${i + 1} removes ${label(op.signer)} from rule ${via}, the rule that authorizes the calls after it. Their approval stops counting for ${later === 1 ? `call ${i + 2}` : `calls ${i + 2} to ${order.length}`}, which need the signers that remain, so approve with them.`,
    });
  });
  return out;
}

/** A hint for each rule left needing more approvals than it has signers: the flag that fixes it. */
function hintsFor(
  ruleIds: ReadonlySet<number>,
  rules: readonly RuleView[],
  vocabulary: Vocabulary,
): string[] {
  return rules
    .filter((r) => ruleIds.has(r.id))
    .map((r) =>
      say(
        vocabulary,
        `If rule ${r.id} should keep working with fewer signers, lower what it needs in the same change: --threshold ${r.id}=N.`,
        `If rule ${r.id} should keep working with fewer signers, lower what it needs in the same change: give rule ${r.id} a lower number in "Approvals a rule needs after the change".`,
      ),
    );
}

// ---------------------------------------------------------------- the calls

/** The rule as the account stores it, from the account itself. The policy setters take this struct. */
export async function readRuleStructs(
  server: rpc.Server,
  network: NetworkConfig,
  account: string,
  source: string,
  ids: readonly number[],
): Promise<Map<number, xdr.ScVal>> {
  const out = new Map<number, xdr.ScVal>();
  for (const id of new Set(ids)) {
    out.set(
      id,
      await readContract(server, network, source, account, "get_context_rule", [u32(id)]),
    );
  }
  return out;
}

/**
 * The live rule struct with the signer list (and the numbers beside it) of the rule as it will be
 * when the call runs. A policy setter trusts the rule it is handed, so it must be the account's
 * own rule: the live one for everything but the signers an earlier call of the same proposal
 * adds or removes. A signer added by an earlier call is numbered after the highest number the
 * account has given out (the policies do not read the numbers).
 */
export function ruleStructAt(
  live: xdr.ScVal,
  rule: RuleView,
  allIds: readonly number[],
): xdr.ScVal {
  if (live.type !== "scvMap") throw new Error("The rule is not a struct");
  let next = Math.max(-1, ...allIds) + 1;
  const ids =
    rule.signerIds !== undefined
      ? rule.signers.map((_, i) => rule.signerIds?.[i] ?? next++)
      : rule.signers.map(() => next++);
  return scMap(
    (live.map ?? []).map((e) => {
      if (e.key.type === "scvSymbol" && e.key.value.toString() === "signers") {
        return [e.key, vec(rule.signers.map(signerScVal))] as const;
      }
      if (e.key.type === "scvSymbol" && e.key.value.toString() === "signer_ids") {
        return [e.key, vec(ids.map(u32))] as const;
      }
      return [e.key, e.val] as const;
    }),
  );
}

/** A call the treasury makes on a policy as itself, through its own `execute`. */
const executeOn = (account: string, target: string, fn: string, args: xdr.ScVal[]): SmartCall => ({
  contract: account,
  function: "execute",
  args: [address(target), sym(fn), vec(args)],
});

/**
 * The call of each step and the rule that approves it. `live` holds the account's own struct of
 * every rule a policy setter touches (see `readRuleStructs`). Each call is one chunk.
 */
export function smartGovernCalls(
  plan: SmartGovernPlan,
  live: ReadonlyMap<number, xdr.ScVal>,
): { calls: SmartCall[]; ruleIds: number[] } {
  const calls: SmartCall[] = [];
  let before = plan.before;
  const allIds = plan.before.flatMap((r) => r.signerIds ?? []);
  for (const step of plan.steps) {
    const op = step.op;
    const account = plan.account;
    switch (op.kind) {
      case "add-signer":
        calls.push(
          op.signers.length === 1
            ? {
                contract: account,
                function: "add_signer",
                args: [u32(op.ruleId), signerScVal(op.signers[0] as SignerRef)],
              }
            : {
                contract: account,
                function: "batch_add_signer",
                args: [u32(op.ruleId), vec(op.signers.map(signerScVal))],
              },
        );
        break;
      case "remove-signer": {
        const e = step.effects[0];
        if (e?.kind !== "remove-signer") throw new Error("A removal carries its signer number");
        calls.push({
          contract: account,
          function: "remove_signer",
          args: [u32(op.ruleId), u32(e.signerRegistryId)],
        });
        break;
      }
      case "set-threshold":
      case "set-limit": {
        const rule = ruleById(before, op.ruleId);
        const struct = live.get(op.ruleId);
        const e = step.effects[0];
        if (!rule || !struct || (e?.kind !== "set-threshold" && e?.kind !== "set-limit")) {
          throw new Error(`The account's own rule ${op.ruleId} was not read`);
        }
        const rs = ruleStructAt(struct, rule, allIds);
        calls.push(
          e.kind === "set-threshold"
            ? executeOn(account, e.policy, "set_threshold", [
                u32(e.threshold),
                rs,
                address(account),
              ])
            : executeOn(account, e.policy, "set_spending_limit", [
                i128(e.limit),
                rs,
                address(account),
              ]),
        );
        break;
      }
      case "set-expiry":
        calls.push({
          contract: account,
          function: "update_context_rule_valid_until",
          args: [u32(op.ruleId), op.ledger === null ? voidVal() : u32(op.ledger)],
        });
        break;
      case "remove-rule":
        calls.push({ contract: account, function: "remove_context_rule", args: [u32(op.ruleId)] });
        break;
      case "add-order":
        calls.push({
          contract: account,
          function: "add_context_rule",
          args: [
            scopeScVal({ kind: "call", contract: op.token }),
            xdrString(op.name),
            op.validUntil === null ? voidVal() : u32(op.validUntil),
            vec([]),
            policiesMap([{ policy: op.policy, params: orderParamsScVal(op.terms) }]),
          ],
        });
        break;
    }
    before = step.rulesAfter;
  }
  return { calls, ruleIds: calls.map(() => plan.via) };
}

/** The ids of the rules whose own struct a plan's calls need (policy setters). */
export const structRulesOf = (plan: SmartGovernPlan): number[] => [
  ...new Set(
    plan.steps
      .filter((s) => s.op.kind === "set-threshold" || s.op.kind === "set-limit")
      .map((s) => s.op.ruleId),
  ),
];

/** The ledger a rule's end should be set to for a number of days from now (a day is 17,280 ledgers). */
export const ledgerAfterDays = (current: number, days: number): number =>
  current + Math.round(days * 17_280);
