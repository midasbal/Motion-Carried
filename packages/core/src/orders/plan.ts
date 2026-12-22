import { StrKey } from "@stellar/stellar-sdk";
import { describeRecipient } from "../accounts/payout.js";
import type { SmartState } from "../proposals/revalidate.js";
import {
  lifetimeProblem,
  longestSpanSeconds,
  MAX_PAYMENTS,
  MIN_PERIOD_SECONDS,
  spanText,
} from "./lifetime.js";
import { type OrderState, type OrderTerms, termsProblems } from "./terms.js";

/** The order a person asks to create: what it pays, on which token, under which deployment of the policy. */
export interface NewOrder {
  readonly token: string;
  /** The deployment of the policy the order is installed on. */
  readonly policy: string;
  readonly name: string;
  readonly terms: OrderTerms;
  /** Last ledger the rule is valid for, or null for no end (the order stops by itself after its last payment). */
  readonly validUntil: number | null;
}

/** The rule the order is, as the treasury will hold it: no signers, the order policy alone, one token. */
export function orderRuleOf(order: NewOrder, id: number): import("../accounts/rules.js").RuleView {
  const state: OrderState = {
    token: order.token,
    payee: order.terms.payee,
    amount: order.terms.amount,
    periodSeconds: order.terms.periodSeconds,
    payments: order.terms.payments,
    paymentsLeft: order.terms.payments,
    nextDue: order.terms.firstDue,
  };
  return {
    id,
    name: order.name,
    scope: { kind: "call", contract: order.token },
    validUntil: order.validUntil,
    signers: [],
    policies: [{ address: order.policy, kind: "standing-order", order: state }],
  };
}

/** The most bytes a rule name may have (the account's own limit). */
const MAX_NAME_BYTES = 20;

/**
 * Everything the contract (or the account) would refuse about a new order, in plain words, before
 * any proposal is built: the terms, the token, the payee, the rule's name and end, and the
 * lifetime limit read from the network (`maxEntryTtl`). Empty when the order can be created.
 */
export function orderCreateProblems(
  order: NewOrder,
  state: Pick<SmartState, "ledger" | "closeTime">,
  account: string,
  maxEntryTtl: number | undefined,
): string[] {
  const out: string[] = [];
  out.push(...termsProblems(order.terms, BigInt(MIN_PERIOD_SECONDS), MAX_PAYMENTS));
  if (!StrKey.isValidContract(order.token)) {
    out.push("A standing order pays one token, and its token must be a contract (a C address).");
  } else if (order.token === account) {
    out.push("The token cannot be the treasury itself.");
  } else if (order.token === order.policy) {
    out.push("The token cannot be the standing order policy.");
  }
  if (!StrKey.isValidContract(order.policy))
    out.push("The standing order policy must be a contract (a C address).");
  try {
    const payee = describeRecipient(order.terms.payee);
    if (payee.base === account)
      out.push("The payee cannot be the treasury itself: it would move nothing.");
  } catch {
    // reported by termsProblems
  }
  const bytes = new TextEncoder().encode(order.name).length;
  if (bytes === 0 || bytes > MAX_NAME_BYTES) {
    out.push(`The rule's name must be from 1 to ${MAX_NAME_BYTES} bytes (it is ${bytes}).`);
  }
  if (
    order.validUntil !== null &&
    (!Number.isInteger(order.validUntil) || order.validUntil <= state.ledger)
  ) {
    out.push(
      `The rule's end (ledger ${order.validUntil}) is not after the current ledger (${state.ledger}).`,
    );
  }
  if (maxEntryTtl === undefined) {
    out.push(
      "The network's longest time to keep a stored entry was not read, so whether the contract would accept this order cannot be checked.",
    );
  } else if (state.closeTime === undefined) {
    out.push(
      "The network's clock was not read, so the wait for the first payment cannot be checked.",
    );
  } else {
    const wait = order.terms.firstDue - BigInt(state.closeTime);
    const problem = lifetimeProblem(
      { waitSeconds: wait, periodSeconds: order.terms.periodSeconds },
      maxEntryTtl,
    );
    if (problem) out.push(problem);
  }
  return out;
}

/** One sentence: how long an order may wait for its first payment and repeat, today. */
export const lifetimeAdvice = (maxEntryTtl: number): string =>
  `The network keeps a stored entry alive for at most ${spanText(longestSpanSeconds(maxEntryTtl))} (counting the safety margin the contract keeps), so today the longest period and the longest wait for the first payment are both ${spanText(longestSpanSeconds(maxEntryTtl))}.`;
