import type { rpc } from "@stellar/stellar-sdk";
import { type RuleView, readRule } from "../accounts/rules.js";
import { TESTNET_POLICIES } from "../accounts/template.js";
import { readWasmHashes } from "../accounts/wasm-hashes.js";
import { readContract } from "../chain.js";
import type { NetworkConfig } from "../network.js";
import { ExecutionRefused } from "../refused.js";
import { address, u32 } from "../scval.js";
import { isStandingOrderWasm } from "./pin.js";
import { type OrderState, readOrderState } from "./terms.js";

/** A refusal to read or send an order, in a sentence for a person. */
export class OrderRefused extends ExecutionRefused {
  constructor(message: string) {
    super(message, "standing order");
    this.name = "OrderRefused";
  }
}

/** An order as the treasury holds it: its rule, the policy deployment it is on, and its state. */
export interface HeldOrder {
  readonly rule: RuleView;
  readonly policy: string;
  readonly order: OrderState;
}

/**
 * The order on one rule of a treasury, read from the chain: the rule must exist, have no signers and
 * one policy, that policy must run the pinned standing order code (read fresh, never remembered),
 * and the policy must report the order.
 */
export async function readHeldOrder(
  server: rpc.Server,
  network: NetworkConfig,
  account: string,
  ruleId: number,
  source: string,
): Promise<HeldOrder> {
  const rule = await readRule(server, network, TESTNET_POLICIES, account, ruleId, source);
  if (!rule) throw new OrderRefused(`The treasury has no rule ${ruleId}.`);
  const only = rule.policies[0];
  if (rule.signers.length !== 0 || rule.policies.length !== 1 || !only) {
    throw new OrderRefused(
      `Rule ${ruleId} ("${rule.name}") is not a standing order: a standing order's rule has no signers and exactly one policy.`,
    );
  }
  const hashes = await readWasmHashes(server, [only.address], { fresh: true });
  const code = hashes[only.address];
  if (code === undefined || !isStandingOrderWasm(code)) {
    throw new OrderRefused(
      `Rule ${ruleId} ("${rule.name}") is not a standing order of the pinned policy: its policy ${only.address} ${code === undefined ? "could not be read from the network" : `runs code ${code}`}.`,
    );
  }
  const state = await readContract(server, network, source, only.address, "get_order", [
    u32(ruleId),
    address(account),
  ]);
  return { rule, policy: only.address, order: readOrderState(state) };
}

/** Where an order stands against the network's clock. */
export type OrderStatus = "waiting" | "due" | "overdue" | "finished";

/** How long after it is due an order may wait before it is called overdue: a quarter of its period, between an hour and a day. */
export function overdueGraceSeconds(periodSeconds: bigint): bigint {
  const quarter = periodSeconds / 4n;
  return quarter < 3_600n ? 3_600n : quarter > 86_400n ? 86_400n : quarter;
}

/** The order's status at a close time (seconds). */
export function statusOf(order: OrderState, closeTime: number): OrderStatus {
  if (order.paymentsLeft === 0) return "finished";
  const now = BigInt(closeTime);
  if (now < order.nextDue) return "waiting";
  return now >= order.nextDue + overdueGraceSeconds(order.periodSeconds) ? "overdue" : "due";
}

/**
 * Creating an order fails closed: the defense against an unsigned rule beside an order depends on
 * knowing what every policy on the treasury is, and a policy is known by its code. When the code of
 * any policy this product does not know by address cannot be read, nothing is built. A screen that
 * only shows the treasury keeps the unknown-policy warning instead.
 */
export async function requirePoliciesReadable(
  server: rpc.Server,
  rules: readonly RuleView[],
): Promise<void> {
  const where = new Map<string, string[]>();
  for (const r of rules) {
    for (const p of r.policies) {
      if (p.kind !== "unknown") continue;
      where.set(p.address, [...(where.get(p.address) ?? []), `rule ${r.id} "${r.name}"`]);
    }
  }
  if (where.size === 0) return;
  let found: Readonly<Record<string, string>> = {};
  try {
    found = await readWasmHashes(server, [...where.keys()], { fresh: true });
  } catch {
    // every policy counts as unread below
  }
  const unread = [...where].filter(([a]) => found[a] === undefined);
  if (unread.length === 0) return;
  throw new OrderRefused(
    `The code of ${unread.length === 1 ? "this policy" : "these policies"} on the treasury could not be read from the network: ${unread
      .map(([a, rules]) => `${a} (${rules.join(", ")})`)
      .join(
        "; ",
      )}. A standing order is only safe beside rules that are known, so nothing was built. Try again in a moment.`,
  );
}

/**
 * How many seconds after a reading of the network's clock an order becomes due, or undefined when
 * it is finished or already due. It is measured on the chain's own clock (the close time of the
 * ledger that was read), so a visitor whose own clock is wrong still learns the right moment.
 */
export function dueInSeconds(order: OrderState, closeTime: number): number | undefined {
  if (order.paymentsLeft === 0) return undefined;
  const left = order.nextDue - BigInt(closeTime);
  return left > 0n ? Number(left) : undefined;
}
