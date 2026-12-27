import { StrKey } from "@stellar/stellar-sdk";
import { utf8 } from "../bytes.js";
import { approxTime } from "../format.js";
import { isOrderRule } from "../orders/describe.js";
import { orderFindings } from "../orders/lint.js";
import {
  productContracts,
  ruleScopeReachesPolicy,
  unsignedAccountRule,
  weakerThanGovernance,
} from "./policy-reach.js";
import { knownVerifierWasm } from "./registry.js";
import {
  approvalsRequired,
  hasLimit,
  isGovernanceScope,
  type RuleView,
  requirementText,
  ruleLabel,
  weightedRequirement,
} from "./rules.js";
import { signerId } from "./signers.js";

/** Limits the account contract enforces (OpenZeppelin stellar-accounts, smart_account/mod.rs). */
export const MAX_RULE_NAME_BYTES = 20;
export const MAX_SIGNERS_PER_RULE = 15;
export const MAX_POLICIES_PER_RULE = 5;

/** What the spending limit policy accepts: a positive limit that fits an i128, and a period of 1 to u32 max ledgers. */
export const MAX_SPENDING_LIMIT = (1n << 127n) - 1n;
export const MAX_PERIOD_LEDGERS = 4_294_967_295;

/**
 * `error` is the linter's top level: a shape that must be fixed. The finding "critical" in the
 * create and govern screens is an `error` here (governance that has ended, or ends within
 * GOVERNANCE_EXPIRY_SOON_LEDGERS, and a setup rule that is weaker than governance).
 */
export type Severity = "error" | "warning" | "info";

/** A governance rule that ends within this many ledgers (30 days at five seconds each) is critical. */
export const GOVERNANCE_EXPIRY_SOON_LEDGERS = 518_400;

export interface Finding {
  /** Stable machine-readable code. */
  readonly code: string;
  readonly severity: Severity;
  readonly ruleIds: readonly number[];
  /** A sentence a treasurer can act on. */
  readonly message: string;
}

export interface LintContext {
  /** The treasury account itself. */
  readonly account: string;
  /**
   * Contracts that batch payouts, whose rule covers only the batch root call. A reader of a live
   * account must pass them (see `liveLintContext`): without them a batch rule looks like a payout
   * rule with no limit.
   */
  readonly batchContracts?: readonly string[];
  /**
   * Current ledger, used to spot rules that have expired. Omit it only for a template: without it an
   * expired governance rule counts as active and the account can look sound when it is locked.
   */
  readonly ledger?: number;
  /** Close time (seconds) of that ledger, to date a rule's end; without it an order's rule end is not compared with its due time. */
  readonly closeTime?: number;
}

const expired = (r: RuleView, ledger: number | undefined): boolean =>
  ledger !== undefined && r.validUntil !== null && r.validUntil < ledger;

/** How many approvals a rule needs, counting a weighted rule by the fewest signers that reach its weight. */
function approvalsOrFewest(rule: RuleView): number | null {
  return approvalsRequired(rule) ?? weightedRequirement(rule)?.fewestSigners ?? null;
}

/**
 * Check a rule set for the shapes that make a treasury unsafe. Pure: it reads
 * nothing from the network. Every finding says what is wrong and what it means.
 */
export function lintRules(rules: readonly RuleView[], ctx: LintContext): Finding[] {
  const out: Finding[] = [];
  const add = (code: string, severity: Severity, ruleIds: number[], message: string): void => {
    out.push({ code, severity, ruleIds, message });
  };
  const batches = new Set(ctx.batchContracts ?? []);
  const active = rules.filter((r) => !expired(r, ctx.ledger));

  // Per rule checks.
  for (const r of rules) {
    const label = ruleLabel(r);
    if (utf8(r.name).length > MAX_RULE_NAME_BYTES) {
      add(
        "name-too-long",
        "error",
        [r.id],
        `Rule ${label} has a name longer than ${MAX_RULE_NAME_BYTES} bytes, which the account refuses.`,
      );
    }
    if (r.signers.length === 0 && r.policies.length === 0) {
      add(
        "rule-empty",
        "error",
        [r.id],
        `Rule ${label} has no signers and no policies, so the account refuses to create it.`,
      );
    }
    if (r.signers.length > MAX_SIGNERS_PER_RULE) {
      add(
        "too-many-signers",
        "error",
        [r.id],
        `Rule ${label} has ${r.signers.length} signers; an account rule holds at most ${MAX_SIGNERS_PER_RULE}.`,
      );
    }
    if (r.policies.length > MAX_POLICIES_PER_RULE) {
      add(
        "too-many-policies",
        "error",
        [r.id],
        `Rule ${label} has ${r.policies.length} policies; an account rule holds at most ${MAX_POLICIES_PER_RULE}.`,
      );
    }
    for (const p of r.policies) {
      if (p.kind === "threshold" && p.threshold !== undefined) {
        if (p.threshold < 1) {
          add(
            "threshold-zero",
            "error",
            [r.id],
            `Rule ${label} needs 0 approvals, so anyone could use it.`,
          );
        } else if (p.threshold > r.signers.length) {
          add(
            "threshold-above-signers",
            "error",
            [r.id],
            `Rule ${label} needs ${p.threshold} approvals but has only ${r.signers.length} signers, so it can never authorize anything.`,
          );
        }
      }
      if (p.kind === "spending-limit") {
        if (p.limit !== undefined && p.limit <= 0n) {
          add(
            "limit-not-positive",
            "error",
            [r.id],
            `Rule ${label} has a spending limit of ${p.limit}, which is not positive. The limit policy refuses to install it.`,
          );
        } else if (p.limit !== undefined && p.limit > MAX_SPENDING_LIMIT) {
          add(
            "limit-too-large",
            "error",
            [r.id],
            `Rule ${label} has a spending limit larger than a token amount can be, which the limit policy refuses.`,
          );
        }
        if (
          p.periodLedgers !== undefined &&
          (!Number.isInteger(p.periodLedgers) ||
            p.periodLedgers < 1 ||
            p.periodLedgers > MAX_PERIOD_LEDGERS)
        ) {
          add(
            "period-invalid",
            "error",
            [r.id],
            `Rule ${label} has a spending period of ${p.periodLedgers} ledgers; the period must be a whole number from 1 to ${MAX_PERIOD_LEDGERS}.`,
          );
        }
      }
      if (p.kind === "spending-limit" && r.scope.kind !== "call") {
        add(
          "limit-not-call-contract",
          "error",
          [r.id],
          `Rule ${label} has a spending limit but is not tied to one token contract. The limit policy only works on a rule for a single token, and the account refuses to install it here.`,
        );
      }
      if (p.kind === "weighted-threshold") {
        const w = weightedRequirement(r);
        if (w && w.fewestSigners === null) {
          add(
            "weighted-unreachable",
            "error",
            [r.id],
            `Rule ${label} needs a total weight of ${w.threshold} but its signers' weights add up to ${w.totalWeight}, so it can never authorize anything.`,
          );
        } else if (w) {
          add("weighted-requirement", "info", [r.id], `Rule ${label} needs ${requirementText(r)}.`);
        } else {
          add(
            "weighted-unread",
            "warning",
            [r.id],
            `Rule ${label} uses a weighted threshold policy whose weights could not be read, so what it needs is not shown.`,
          );
        }
        if (w && w.unweighted > 0) {
          add(
            "signer-without-weight",
            "warning",
            [r.id],
            `Rule ${label} has ${w.unweighted} signer${w.unweighted === 1 ? "" : "s"} with no weight in its weighted policy, so ${w.unweighted === 1 ? "that approval counts" : "those approvals count"} for nothing.`,
          );
        }
      }
      if (p.kind === "unknown") {
        add(
          "unknown-policy",
          "warning",
          [r.id],
          `Rule ${label} uses a policy contract this product does not know (${p.address.slice(0, 8)}...), so what it enforces cannot be checked.`,
        );
      }
    }
    for (const sg of r.signers) {
      if (sg.kind === "external" && knownVerifierWasm(sg.verifier) === undefined) {
        add(
          "unknown-verifier",
          "warning",
          [r.id],
          `Rule ${label} has a signer whose key is checked by the verifier contract ${sg.verifier}, which is not one this product has reviewed. A verifier that always answers yes would make that signer anyone.`,
        );
      } else if (sg.kind === "delegated" && StrKey.isValidContract(sg.address)) {
        add(
          "contract-delegate",
          "warning",
          [r.id],
          `Rule ${label} has the contract ${sg.address} as a signer (${signerId(sg)}). That contract's own code decides whether an approval counts, and a contract that always agrees would make the signer anyone.`,
        );
      }
    }
    if (hasLimit(r) && r.signers.length > 1 && approvalsRequired(r) === 1) {
      const onlyLimit = !r.policies.some(
        (p) => p.kind === "threshold" || p.kind === "weighted-threshold",
      );
      if (onlyLimit) {
        add(
          "limit-without-threshold",
          "error",
          [r.id],
          `Rule ${label} has a spending limit but no approval threshold, so any single one of its ${r.signers.length} signers can spend up to the limit alone.`,
        );
      }
    }
    if (r.scope.kind === "call" && batches.has(r.scope.contract) && hasLimit(r)) {
      add(
        "limit-on-batch-rule",
        "error",
        [r.id],
        `Rule ${label} covers the batch contract and has a spending limit. The limit policy only understands token transfers, so every batch call would be refused.`,
      );
    }
    if (expired(r, ctx.ledger)) {
      add(
        "rule-expired",
        "warning",
        [r.id],
        `Rule ${label} has expired and no longer authorizes anything.`,
      );
    }
  }

  // Rule names identify rules to people and to the template check, so they must be unique.
  const byName = new Map<string, RuleView[]>();
  for (const r of rules) byName.set(r.name, [...(byName.get(r.name) ?? []), r]);
  for (const [name, group] of byName) {
    if (group.length > 1) {
      add(
        "duplicate-rule-name",
        "error",
        group.map((r) => r.id),
        `${group.length} rules are named "${name}". Rule names must be unique, or nobody can tell them apart.`,
      );
    }
  }

  // The bypass: a signer picks the rule for each call, so any rule that can authorize
  // a token transfer without the limit makes the limit optional.
  const limited = active.filter((r) => r.scope.kind === "call" && hasLimit(r));
  // Two limited rules for one token do not add up to one limit: signers pick the rule per call,
  // so each rule is its own allowance and the effective limit is their sum.
  const limitedByToken = new Map<string, RuleView[]>();
  for (const r of limited) {
    if (r.scope.kind !== "call") continue;
    const key = r.scope.contract.toUpperCase();
    limitedByToken.set(key, [...(limitedByToken.get(key) ?? []), r]);
  }
  for (const group of limitedByToken.values()) {
    if (group.length > 1 && group[0]?.scope.kind === "call") {
      add(
        "limit-split-across-rules",
        "error",
        group.map((r) => r.id),
        `${group.length} rules limit the same token (${group.map((r) => ruleLabel(r)).join(", ")}). Signers choose the rule for each call, so the real limit is the sum of their limits, not any one of them. Keep one limited rule per token.`,
      );
    }
  }
  for (const l of limited) {
    if (l.scope.kind !== "call") continue;
    const token = l.scope.contract;
    const lApprovals = approvalsRequired(l);
    for (const r of active) {
      if (r.id === l.id || hasLimit(r) || isOrderRule(r)) continue;
      if (r.scope.kind === "default") {
        add(
          "default-bypasses-limit",
          "error",
          [r.id, l.id],
          `The Default rule ${ruleLabel(r)} can authorize any call, including transfers of the token that rule ${l.id} limits. Signers choose which rule applies to each call, so they can pick the Default rule and skip the limit. Remove the Default rule.`,
        );
      } else if (r.scope.kind === "call" && r.scope.contract === token) {
        const rApprovals = approvalsRequired(r);
        const stricter = rApprovals !== null && lApprovals !== null && rApprovals > lApprovals;
        if (stricter) {
          add(
            "unlimited-path-stricter",
            "warning",
            [r.id, l.id],
            `Rule ${ruleLabel(r)} can move the same token without a limit but needs more approvals (${rApprovals}) than the limited rule ${l.id} (${lApprovals}). That is a deliberate escape from the limit; make sure it is intended.`,
          );
        } else {
          add(
            "limit-bypass-sibling",
            "error",
            [r.id, l.id],
            `Rule ${ruleLabel(r)} can move the same token as the limited rule ${l.id} with no limit and no more approvals. Signers choose the rule per call, so they can pick this one and skip the limit.`,
          );
        }
      }
    }
  }
  if (limited.length === 0) {
    for (const r of active) {
      if (r.scope.kind === "default") {
        add(
          "default-rule-present",
          "warning",
          [r.id],
          `The Default rule ${ruleLabel(r)} can authorize any call. Prefer rules scoped to the account, to each token and to the batch contract.`,
        );
      }
    }
  }

  // Governance: the rule that can change the account's own rules.
  const governance = active.filter((r) => isGovernanceScope(r.scope, ctx.account));
  if (governance.length === 0) {
    add(
      "no-governance",
      "error",
      [],
      "No active rule can authorize calls to the account itself, so signers, rules and policies can never be changed again. Add a rule scoped to the account.",
    );
  }
  // A rule that can call a policy contract can call its setters: the threshold and the spending
  // limit the account relies on. Only rules at least as strong as governance may reach them.
  const policyContracts = productContracts(rules);
  for (const r of active) {
    if (r.scope.kind === "default" && r.id === 0) continue; // the setup rule has its own findings below
    if (!ruleScopeReachesPolicy(r, policyContracts) || !weakerThanGovernance(r, rules, ctx.account))
      continue;
    const needs = approvalsRequired(r);
    add(
      "rule-reaches-policy",
      "error",
      [r.id],
      `CRITICAL: rule ${ruleLabel(r)} ${
        r.scope.kind === "default"
          ? "has the Default scope, so it can call any contract, including the threshold and spending limit policies"
          : `is scoped on a policy or verifier contract (${r.scope.kind === "call" ? r.scope.contract : ""})`
      }, and ${needs === null ? "what it needs cannot be read" : `needs ${needs} approval${needs === 1 ? "" : "s"}`}, less than governance. Its signers could change a threshold or a spending limit directly, and so rewrite what governance and the payout rules require. Scope it to the account or to one token.`,
    );
  }
  for (const r of active) {
    if (!unsignedAccountRule(r, ctx.account)) continue;
    add(
      "unsigned-default",
      "error",
      [r.id],
      `CRITICAL: rule ${ruleLabel(r)} covers ${
        r.scope.kind === "default"
          ? "every call that no more specific rule covers"
          : "the account itself"
      } and has ${r.signers.length === 0 ? "no signers" : "only policies this product cannot read"}. Whatever its policies accept authorizes any call that scope covers, with no approval of a person.`,
    );
  }
  const payouts = active.filter(
    (r) =>
      r.scope.kind === "call" &&
      r.scope.contract !== ctx.account &&
      !batches.has(r.scope.contract) &&
      !isOrderRule(r),
  );
  for (const g of governance.filter((r) => r.scope.kind === "call")) {
    const gA = approvalsRequired(g);
    for (const p of payouts) {
      const pA = approvalsRequired(p);
      if (gA === null || pA === null) continue;
      if (gA < pA) {
        add(
          "governance-weaker-than-payout",
          "error",
          [g.id, p.id],
          `The rule that changes the account ${ruleLabel(g)} needs ${gA} approvals, fewer than the payout rule ${ruleLabel(p)} (${pA}). A smaller group could rewrite the limits.`,
        );
      } else if (gA === pA) {
        add(
          "governance-equal-to-payout",
          "warning",
          [g.id, p.id],
          `The rule that changes the account ${ruleLabel(g)} needs the same ${gA} approvals as the payout rule ${ruleLabel(p)}. The same signers who approve payouts can therefore approve a call to the account's execute function, which moves any amount with no spending limit, so the spending limit only advises: it stops mistakes, not the signers. Governance should need more approvals than payouts.`,
        );
      }
    }
  }
  // A second rule on the account itself, other than the setup rule, that needs fewer approvals than
  // the strongest rule that changes the account (or that cannot be read): whoever satisfies it can
  // change rules and signers and, through execute, move any token with no spending limit. The
  // product's own planner never makes one, so one that appears came from another client.
  for (const r of active) {
    if (r.scope.kind !== "call" || r.scope.contract !== ctx.account) continue;
    const own = approvalsOrFewest(r);
    const strongest = governance
      .filter((g) => g.id !== r.id && g.scope.kind === "call")
      .map(approvalsOrFewest)
      .filter((n): n is number => n !== null);
    const top = strongest.length === 0 ? null : Math.max(...strongest);
    if (own !== null && (top === null || own >= top)) continue;
    add(
      "account-rule-weaker-than-governance",
      "error",
      [r.id],
      `CRITICAL: rule ${ruleLabel(r)} is scoped to the treasury itself, so whoever satisfies it can change the treasury's rules and signers and, through the treasury's execute call, move any token with no spending limit, and ${
        own === null
          ? "what it needs cannot be read"
          : `it needs ${own} approval${own === 1 ? "" : "s"}, fewer than the ${top} the strongest rule on the treasury itself needs`
      }.`,
    );
  }
  // A governance rule with an end is a clock on the treasury's ability to change: when the last one
  // ends, signers, rules and policies are frozen. Any end is a warning; one that is near or past is critical.
  for (const g of rules.filter((r) => isGovernanceScope(r.scope, ctx.account))) {
    if (g.validUntil === null) continue;
    const label = ruleLabel(g);
    if (ctx.ledger === undefined) {
      add(
        "governance-expires",
        "warning",
        [g.id],
        `Governance rule ${label} ends at ledger ${g.validUntil}. After it ends it authorizes nothing; renew it before then, or the treasury's signers, rules and policies cannot be changed.`,
      );
    } else if (g.validUntil < ctx.ledger) {
      add(
        "governance-ended",
        "error",
        [g.id],
        `CRITICAL: governance rule ${label} ended at ledger ${g.validUntil} (the network is at ${ctx.ledger}) and authorizes nothing now. ${governance.length === 0 ? "No other rule can change the treasury, so its signers, rules and policies are frozen." : "Other governance rules still work; renew or replace this one."}`,
      );
    } else {
      const left = g.validUntil - ctx.ledger;
      const when = `in ${left} ledgers (${approxTime(left * 5)})`;
      if (left <= GOVERNANCE_EXPIRY_SOON_LEDGERS) {
        add(
          "governance-expiry-soon",
          "error",
          [g.id],
          `CRITICAL: governance rule ${label} ends ${when}, at ledger ${g.validUntil}. When it ends the treasury's signers, rules and policies cannot be changed unless another governance rule is in place. Renew it now.`,
        );
      } else {
        add(
          "governance-expires",
          "warning",
          [g.id],
          `Governance rule ${label} ends ${when}, at ledger ${g.validUntil}. Renew it before then, or the treasury's signers, rules and policies cannot be changed.`,
        );
      }
    }
  }

  // The setup rule (rule 0, a Default rule the constructor makes) must be gone before the treasury
  // is funded, however many approvals it needs: a Default rule with no limit lets its signers move
  // any amount and do anything governance can. With fewer approvals than governance it is also
  // a way round governance itself.
  const bootstrap = rules.find((r) => r.id === 0 && r.scope.kind === "default");
  if (bootstrap && !expired(bootstrap, ctx.ledger)) {
    const bNeeds = approvalsRequired(bootstrap);
    const gNeeds = governance
      .filter((g) => g.id !== 0 && g.scope.kind === "call")
      .map(approvalsRequired)
      .filter((n): n is number => n !== null);
    if (bNeeds !== null && gNeeds.length > 0 && bNeeds < Math.min(...gNeeds)) {
      add(
        "bootstrap-rule-weaker",
        "error",
        [bootstrap.id],
        `CRITICAL: the setup rule ${ruleLabel(bootstrap)} is still in place and needs ${bNeeds} approval${bNeeds === 1 ? "" : "s"}, fewer than the governance rule (${Math.min(...gNeeds)}). Whoever holds ${bNeeds === 1 ? "that one key" : `those ${bNeeds} keys`} can do anything governance can, with no spending limit. Do not fund this treasury until rule 0 is removed.`,
      );
    } else {
      add(
        "bootstrap-rule-standing",
        "error",
        [bootstrap.id],
        `CRITICAL: the setup rule ${ruleLabel(bootstrap)} is still in place. It is a Default rule with no spending limit, so its signers can move any amount and do anything governance can. Do not fund this treasury until rule 0 is removed.`,
      );
    }
  }

  for (const g of governance) {
    add(
      "governance-power",
      "info",
      [g.id],
      `Rule ${ruleLabel(g)} can authorize anything the account does itself: changing rules and signers, upgrading the account code, and moving funds through the account's execute call with no spending limit. Give it the strictest threshold.`,
    );
  }

  for (const g of governance) {
    const need = approvalsRequired(g);
    if (need !== null && g.signers.length >= 3 && need === g.signers.length) {
      add(
        "governance-needs-everyone",
        "info",
        [g.id],
        `Rule ${ruleLabel(g)} needs all ${need} of its signers (strict governance, the default for three or four signers). Trade-off: if one key is lost, no signer can be replaced and no rule can change, while payouts continue under their own threshold. A smaller governance group would avoid that, but it would also let fewer people replace signers or move funds with no spending limit through execute.`,
      );
    }
  }

  // A rule with no limit that can call a token contract can call approve there, and an approved
  // spender then moves funds with transfer_from and no limit. A rule WITH the spending limit is skipped
  // on purpose: that policy lets through only a transfer inside the limit and refuses every other
  // function (approve included), and it cannot be installed on a Default rule at all.
  for (const r of active) {
    if (hasLimit(r) || isOrderRule(r)) continue;
    const reachesToken =
      r.scope.kind === "default" ||
      (r.scope.kind === "call" &&
        r.scope.contract !== ctx.account &&
        !batches.has(r.scope.contract));
    if (!reachesToken) continue;
    add(
      "unlimited-rule-can-approve",
      "warning",
      [r.id],
      `Rule ${ruleLabel(r)} has no spending limit and ${
        r.scope.kind === "default"
          ? "can call any contract, including a token"
          : "can call a token contract"
      }, so its signers can approve a spender, which bypasses every spending limit: the spender then moves funds with transfer_from and the limit never sees it.`,
    );
  }

  // Payout rules without a limit.
  for (const p of payouts) {
    if (!hasLimit(p)) {
      add(
        "payout-without-limit",
        "warning",
        [p.id],
        `Payout rule ${ruleLabel(p)} has no spending limit, so the approvers can move any amount.`,
      );
    }
  }
  out.push(...orderFindings(rules, ctx));
  return out;
}

export const errorsOf = (findings: readonly Finding[]): Finding[] =>
  findings.filter((f) => f.severity === "error");
