import type { DecodedLine, DecodedOrderChange } from "../accounts/decode.js";

/**
 * What a chunk does to standing orders, as the line the independent Rust checker answers to
 * `orders-entry`. This module reads no bytes: it writes the structured order changes of the decode
 * a person reads (`DecodedLine.orders`, read by the shape of a rule's policy parameters alone,
 * whichever contract the policy is) as that line, so what the two programs compare is the decode's
 * own reading on one side and the checker's reading of the bytes on the other.
 *
 *   add|<name hex>|<policy>|<payee>|<amount>|<period seconds>|<payments>|<first due>|<ends at ledger or ->
 *   unreadable|<policy>
 *   remove|<rule id or ?>
 *
 * joined with `;`, or `-` when there is none.
 */
const orderLine = (o: DecodedOrderChange): string =>
  o.kind === "add"
    ? `add|${o.nameHex}|${o.policy}|${o.payee}|${o.amount}|${o.periodSeconds}|${o.payments}|${o.firstDue}|${o.ends}`
    : o.kind === "unreadable"
      ? `unreadable|${o.policy}`
      : `remove|${o.rule}`;

/** The line for the standing order changes of a decode's lines, in the order the decode lists them. */
export function ordersOfLines(lines: readonly DecodedLine[]): string {
  const items = lines.flatMap((l) => (l.orders ?? []).map(orderLine));
  return items.length === 0 ? "-" : items.join(";");
}
