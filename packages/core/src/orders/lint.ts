import type { Finding, LintContext } from "../accounts/linter.js";
import { type RuleView, ruleLabel } from "../accounts/rules.js";
import { dateText, durationText, isOrderRule } from "./describe.js";

/**
 * The defense a treasury with standing orders needs. An order is payable by anyone with no
 * signature, so a few shapes that are harmless on their own are not harmless beside one:
 *
 * - another rule that can be used without a signature: it can carry the root of an authorization
 *   under which a payment of an order is declared and never run, using up one of its payments;
 * - orders from two policy deployments: each deployment keeps its own one-payment-per-ledger guard,
 *   so two do not see each other;
 * - a rule scoped to the policy contract itself: it would let calls on the policy be authorized.
 *
 * All three are critical. An order whose rule ends before it is due can never pay: a warning.
 */

const expiredAt = (r: RuleView, ledger: number | undefined): boolean =>
  ledger !== undefined && r.validUntil !== null && r.validUntil < ledger;

/** Why a rule that is not an order can be used with no signature, or undefined when it cannot. */
function withoutSignature(
  r: RuleView,
): { readonly why: string; readonly certain: boolean } | undefined {
  if (r.signers.length === 0) {
    return {
      why: "it has no signers, so nothing but its policies stands in the way",
      certain: true,
    };
  }
  for (const p of r.policies) {
    if ((p.kind === "threshold" || p.kind === "weighted-threshold") && (p.threshold ?? 1) < 1) {
      return { why: "it needs 0 approvals", certain: true };
    }
  }
  if (r.policies.some((p) => p.kind === "unknown")) {
    return {
      why: "it uses a policy contract this product cannot read, which may accept an authorization that carries no signature",
      certain: false,
    };
  }
  return undefined;
}

export function orderFindings(rules: readonly RuleView[], ctx: LintContext): Finding[] {
  const out: Finding[] = [];
  const add = (
    code: string,
    severity: Finding["severity"],
    ruleIds: number[],
    message: string,
  ): void => {
    out.push({ code, severity, ruleIds, message });
  };
  const orderRules = rules.filter(isOrderRule);
  const live = orderRules.filter((r) => !expiredAt(r, ctx.ledger));
  if (orderRules.length === 0) return out;

  // Orders from more than one deployment of the policy.
  const deployments = new Map<string, number[]>();
  for (const r of orderRules) {
    for (const p of r.policies) {
      if (p.kind !== "standing-order") continue;
      const key = p.address.toUpperCase();
      deployments.set(key, [...(deployments.get(key) ?? []), r.id]);
    }
  }
  if (deployments.size > 1) {
    add(
      "order-two-policies",
      "error",
      [...deployments.values()].flat(),
      `CRITICAL: this treasury has standing orders from ${deployments.size} different deployments of the policy (${[...deployments.keys()].join(", ")}). Each deployment keeps its own guard that allows one order payment per treasury per ledger, so two deployments do not see each other's payments. Keep every order on one deployment: cancel the orders of the others and create them again on one.`,
    );
  }

  // A rule scoped to the policy contract itself.
  const policyAddresses = new Set([...deployments.keys()]);
  for (const r of rules) {
    if (r.scope.kind === "call" && policyAddresses.has(r.scope.contract.toUpperCase())) {
      add(
        "order-policy-scope",
        "error",
        [r.id],
        `CRITICAL: rule ${ruleLabel(r)} is scoped to the standing order policy contract itself, so it could authorize calls on that contract. No rule may cover the policy contract: remove it.`,
      );
    }
  }

  // Any other rule that can be used without a signature, while an order is in force.
  if (live.length > 0) {
    for (const r of rules) {
      if (isOrderRule(r) || expiredAt(r, ctx.ledger)) continue;
      const found = withoutSignature(r);
      if (!found) continue;
      add(
        found.certain ? "order-unsigned-rule" : "order-unread-rule",
        "error",
        [r.id],
        `CRITICAL: rule ${ruleLabel(r)} ${found.certain ? "can be used without a signature" : "may be usable without a signature"} (${found.why}) and it is not a standing order of the pinned policy. On a treasury with standing orders, such a rule can carry an authorization under which a payment of an order is declared but never run, using up one of its payments. Remove the rule, or give it signers and a threshold.`,
      );
    }
  }

  // An order whose rule ends before it can pay.
  if (ctx.ledger !== undefined && ctx.closeTime !== undefined) {
    for (const r of live) {
      if (r.validUntil === null) continue;
      const order = r.policies.find((p) => p.kind === "standing-order")?.order;
      if (!order || order.paymentsLeft === 0) continue;
      const endsAt = BigInt(ctx.closeTime) + BigInt(r.validUntil - ctx.ledger) * 5n;
      const lastDue = order.nextDue + BigInt(order.paymentsLeft - 1) * order.periodSeconds;
      const end = `ledger ${r.validUntil} (expected ${dateText(endsAt)})`;
      if (endsAt < order.nextDue) {
        add(
          "order-ends-before-first-due",
          "warning",
          [r.id],
          `Rule ${ruleLabel(r)} ends at ${end}, before its order's next payment is due (${dateText(order.nextDue)}), so the order can never pay. Give the rule a later end, or none: the order stops by itself after its last payment.`,
        );
      } else if (endsAt < lastDue) {
        const payable = (endsAt - order.nextDue) / order.periodSeconds + 1n;
        add(
          "order-ends-before-last",
          "warning",
          [r.id],
          `Rule ${ruleLabel(r)} ends at ${end}, before its order's last payment is due (${dateText(lastDue)}): only ${payable} of the ${order.paymentsLeft} payments left can be made, one every ${durationText(order.periodSeconds)}.`,
        );
      }
    }
  }
  return out;
}
