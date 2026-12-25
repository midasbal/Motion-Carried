import type { DecodedLine, DecodedPayment } from "../accounts/decode.js";
import { decodedLinesOf } from "./decoded.js";
import type { ChunkRecord } from "./model.js";

/**
 * What one chunk pays, in the order the decode a person reads states it: the token, the payee and
 * the amount of every transfer, batch payment and account creation. The second implementation
 * reads the same from the signed bytes, and the two are compared.
 */
export function decodedPayments(signable: ChunkRecord["signable"]): DecodedPayment[] {
  return paymentsOfLines(decodedLinesOf(signable));
}

/** The payments of the lines of a decode, in order: the same values the sentences of those lines are written from. */
export const paymentsOfLines = (lines: readonly DecodedLine[]): DecodedPayment[] =>
  lines.flatMap((l) => (l.pays ? [l.pays] : []));

/** The form the second implementation answers in: `token|payee|amount` joined with `;`, or `-`. */
export const paymentsText = (paid: readonly DecodedPayment[]): string =>
  paid.length === 0 ? "-" : paid.map((p) => `${p.token}|${p.payee}|${p.amount}`).join(";");

/**
 * One sentence when a payment of the list cannot be read (a part of it is `?`, which both
 * implementations write for a token, a payee or an amount that is not the kind of value a payment
 * has), or nothing when every payment reads. A signature must not cover a payment nobody can read,
 * so the independent check refuses it with this sentence even though both readings agree.
 */
export function unreadablePayment(text: string): string | undefined {
  const rows = text.split(";");
  for (const [i, row] of rows.entries()) {
    const [token, payee, amount] = row.split("|");
    const what = token === "?" ? "token" : payee === "?" ? "payee" : amount === "?" ? "amount" : "";
    if (what)
      return `payment ${i + 1} cannot be read: its ${what} is not ${what === "amount" ? "a number" : "an address"}`;
  }
  return undefined;
}
