import { TESTNET } from "../network.js";
import { standingOrderPolicy } from "../orders/pin.js";
import { PINNED_TESTNET_CONTRACTS } from "./registry.js";
import { approvalsRequired, isGovernanceScope, type RuleView } from "./rules.js";

const upper = (a: string): string => a.trim().toUpperCase();

/**
 * The contracts a rule must not be scoped on and no payment may go to: the policies and verifiers
 * this product pins, the standing order policy of the network, and every policy and verifier
 * the given rules install or use, whatever their address. A batch payout contract is not among
 * them: payout rules are scoped on it by design, and it holds no setter.
 */
export function productContracts(
  rules: readonly RuleView[] = [],
  extra: readonly string[] = [],
): ReadonlySet<string> {
  const out = new Set<string>(PINNED_TESTNET_CONTRACTS.map((c) => upper(c.address)));
  const order = standingOrderPolicy(TESTNET);
  if (order) out.add(upper(order));
  for (const r of rules) {
    for (const p of r.policies) out.add(upper(p.address));
    for (const s of r.signers) if (s.kind === "external") out.add(upper(s.verifier));
  }
  for (const e of extra) out.add(upper(e));
  return out;
}

/** True when the address is one of the contracts `productContracts` lists. */
export const isProductContract = (address: string, contracts: ReadonlySet<string>): boolean =>
  contracts.has(upper(address));

/**
 * True when the rule can call a policy contract directly: it has the Default scope, or its scope is
 * a call on one of `contracts`.
 */
export function ruleScopeReachesPolicy(rule: RuleView, contracts: ReadonlySet<string>): boolean {
  return (
    rule.scope.kind === "default" ||
    (rule.scope.kind === "call" && contracts.has(upper(rule.scope.contract)))
  );
}

/**
 * True when the rule needs fewer approvals than the weakest governance rule, or when that cannot
 * be compared (an approval count that cannot be read, or no governance rule at all). Counted as
 * the governance check counts: `approvalsRequired`.
 */
export function weakerThanGovernance(
  rule: RuleView,
  rules: readonly RuleView[],
  account: string,
): boolean {
  const own = approvalsRequired(rule);
  const governing = rules
    .filter(
      (r) => r.id !== rule.id && r.scope.kind === "call" && isGovernanceScope(r.scope, account),
    )
    .map(approvalsRequired);
  if (governing.length === 0) return true;
  if (own === null || governing.some((g) => g === null)) return true;
  return own < Math.min(...(governing as number[]));
}

/**
 * True when a rule scoped to the whole account (the Default scope, or the account's own address)
 * has no signer to ask, or only policies this product cannot read: whatever its policies accept
 * then authorizes any call the scope covers.
 */
export function unsignedAccountRule(rule: RuleView, account: string): boolean {
  if (!isGovernanceScope(rule.scope, account)) return false;
  if (rule.signers.length === 0) return true;
  return rule.policies.length > 0 && rule.policies.every((p) => p.kind === "unknown");
}
