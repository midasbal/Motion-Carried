import type { ProposalKind } from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import { fail } from "./respond.js";

/** A treasury address from a request: a contract is a smart account, a G key a classic one. */
export function treasuryOf(address: string): { kind: ProposalKind; address: string } {
  if (StrKey.isValidContract(address)) return { kind: "smart", address };
  if (StrKey.isValidEd25519PublicKey(address)) return { kind: "classic", address };
  return fail("bad_request", "Give the treasury address, as C... or G....");
}
