import { type DecodedPayment, describeProposal } from "../accounts/decode.js";
import { describeClassic } from "../classic/decode.js";
import { type ChunkRecord, isClassicChunk, isSmartChunk } from "./model.js";

/**
 * What one chunk pays, in the order the decode a person reads states it: the token, the payee and
 * the amount of every transfer, batch payment and account creation. The second implementation
 * reads the same from the signed bytes, and the two are compared.
 */
export function decodedPayments(signable: ChunkRecord["signable"]): DecodedPayment[] {
  if (isSmartChunk(signable)) {
    return describeProposal(signable).lines.flatMap((l) => (l.pays ? [l.pays] : []));
  }
  if (!isClassicChunk(signable)) throw new Error("Unknown chunk");
  return describeClassic(signable).lines.flatMap((l) => (l.pays ? [l.pays] : []));
}

/** The form the second implementation answers in: `token|payee|amount` joined with `;`, or `-`. */
export const paymentsText = (paid: readonly DecodedPayment[]): string =>
  paid.length === 0 ? "-" : paid.map((p) => `${p.token}|${p.payee}|${p.amount}`).join(";");
