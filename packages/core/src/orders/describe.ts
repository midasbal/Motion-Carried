import { describeRecipient } from "../accounts/payout.js";
import type { RuleView } from "../accounts/rules.js";
import { approxTime } from "../format.js";
import { type OrderState, type OrderTerms, totalOf } from "./terms.js";

/**
 * The words for standing orders, written once: the decode, the verify page, the pool's displays,
 * the authority map, the signer-loss drill and the order commands all use these functions, so an
 * order reads the same everywhere. Addresses are written in full; nothing here shortens one.
 */

const DAY = 86_400n;
const HOUR = 3_600n;
const MINUTE = 60n;

const grouped = (n: bigint): string => n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** A length of time as the largest whole unit that holds it exactly: "30 days", "12 hours", "90 seconds". */
export function durationText(seconds: bigint): string {
  const unit = (n: bigint, name: string): string => `${grouped(n)} ${name}${n === 1n ? "" : "s"}`;
  if (seconds > 0n && seconds % DAY === 0n) return unit(seconds / DAY, "day");
  if (seconds > 0n && seconds % HOUR === 0n) return unit(seconds / HOUR, "hour");
  if (seconds > 0n && seconds % MINUTE === 0n) return unit(seconds / MINUTE, "minute");
  return unit(seconds, "second");
}

/** The same with the exact seconds beside it when the unit is not seconds: "30 days (2,592,000 seconds)". */
export function exactDurationText(seconds: bigint): string {
  const words = durationText(seconds);
  return words.endsWith(" second") || words.endsWith(" seconds")
    ? words
    : `${words} (${grouped(seconds)} seconds)`;
}

/** A close time as a UTC date and time ("2027-01-03 09:00 UTC"), seconds shown only when they are not zero. */
export function dateText(closeTime: bigint): string {
  if (closeTime < 0n || closeTime > 8_000_000_000_000n) {
    return `a time too far away to write as a date (close time ${closeTime})`;
  }
  const iso = new Date(Number(closeTime) * 1000).toISOString();
  const date = iso.slice(0, 10);
  const time = iso.slice(11, 19);
  return `${date} ${time.endsWith(":00") ? time.slice(0, 5) : time} UTC`;
}

/** A payee in full, saying whether a memo id is part of what is matched. */
export function payeeWords(payee: string): string {
  try {
    const r = describeRecipient(payee);
    const kind = r.kind === "contract" || r.kind === "muxed-contract" ? "contract " : "";
    return r.muxId === undefined
      ? `${kind}${r.base} (no memo id)`
      : `${kind}${r.base} (memo id ${r.muxId}, which must match exactly)`;
  } catch {
    return payee;
  }
}

/** A payment's amount formatter: the token's amount in its own units. */
export type Amount = (base: bigint) => string;

/** What an order pays, in one sentence: amount, payee, period, count, total, first due time. */
export function termsText(t: OrderTerms, amount: Amount): string {
  return `pays exactly ${amount(t.amount)} to ${payeeWords(t.payee)}, once every ${exactDurationText(t.periodSeconds)}, ${t.payments} payment${t.payments === 1 ? "" : "s"} in all (${amount(totalOf(t))}), the first from ${dateText(t.firstDue)}`;
}

/**
 * An order as the treasury's own readers show it: anyone may send exactly this payment, no sooner
 * than every period, with the payments left and when the next one is due.
 */
export function stateText(o: OrderState, amount: Amount): string {
  const left =
    o.paymentsLeft === 0
      ? "none left (finished)"
      : `${o.paymentsLeft} of ${o.payments} left (${amount(o.amount * BigInt(o.paymentsLeft))})`;
  return `anyone may send exactly ${amount(o.amount)} to ${payeeWords(o.payee)}, no sooner than every ${exactDurationText(o.periodSeconds)}, ${left}${o.paymentsLeft === 0 ? "" : `, the next from ${dateText(o.nextDue)}`}`;
}

/** The orders the rules hold, with the rule each is on. */
export function ordersOf(
  rules: readonly RuleView[],
): { readonly rule: RuleView; readonly order: OrderState }[] {
  const out: { rule: RuleView; order: OrderState }[] = [];
  for (const rule of rules) {
    for (const p of rule.policies) {
      if (p.kind === "standing-order" && p.order) out.push({ rule, order: p.order });
    }
  }
  return out;
}

/** True when the rule carries an order policy. */
export const isOrderRule = (rule: RuleView): boolean =>
  rule.policies.some((p) => p.kind === "standing-order");

/** A period of ledgers in words: "day" for one day, else a rough wait. */
function periodWords(periodLedgers: number, ledgerSeconds: number): string {
  const seconds = periodLedgers * ledgerSeconds;
  if (seconds === 86_400) return "day";
  if (seconds > 0 && seconds % 86_400 === 0) return `${seconds / 86_400} days`;
  return approxTime(seconds);
}

/**
 * What a treasury can pay out of one token without anyone signing for each payment, beside what
 * its signers approve: the payout limit per period plus every order's amount per period. A token
 * with no limit or order says nothing. `extra` adds an order that is being created.
 */
export function spendingPowerText(
  rules: readonly RuleView[],
  token: string,
  amount: Amount,
  ledgerSeconds: number,
  extra?: OrderTerms,
): string | undefined {
  const parts: string[] = [];
  const payout = rules.find(
    (r) =>
      r.scope.kind === "call" &&
      r.scope.contract === token &&
      r.policies.some((p) => p.kind === "spending-limit" && p.limit !== undefined),
  );
  const limit = payout?.policies.find((p) => p.kind === "spending-limit");
  if (limit?.limit !== undefined && limit.periodLedgers !== undefined) {
    parts.push(
      `up to ${amount(limit.limit)} per ${periodWords(limit.periodLedgers, ledgerSeconds)} through payouts its signers approve`,
    );
  }
  for (const { order } of ordersOf(rules)) {
    if (order.token !== token || order.paymentsLeft === 0) continue;
    parts.push(
      `${amount(order.amount)} every ${durationText(order.periodSeconds)} to ${order.payee} by standing order`,
    );
  }
  if (extra) {
    parts.push(
      `${amount(extra.amount)} every ${durationText(extra.periodSeconds)} to ${extra.payee} by this standing order`,
    );
  }
  return parts.length === 0 ? undefined : parts.join(", plus ");
}

/**
 * The one warning about a new order: anyone can send each payment with no approval, the rule can
 * pay only this payee this amount, and what the treasury can now pay out without anyone signing
 * for each payment. The decode of the proposal and the plan that builds it print the same words.
 */
export function unsignedWarning(
  order: OrderTerms,
  token: string,
  amount: Amount,
  rules: readonly RuleView[],
  ledgerSeconds: number,
): string {
  const power = spendingPowerText(rules, token, amount, ledgerSeconds, order);
  return `Anyone can send each of these payments, and no approval is asked for them. The rule can pay only this payee this amount, never sooner than ${durationText(order.periodSeconds)} after the last one, and it does not count against any payout limit of the treasury.${power === undefined ? "" : ` Together the treasury can now pay out ${power}.`}`;
}
