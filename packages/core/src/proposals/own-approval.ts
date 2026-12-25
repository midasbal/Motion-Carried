import { StrKey } from "@stellar/stellar-sdk";
import { toHex } from "../bytes.js";
import type { Proposal } from "./model.js";

/** Who is acting on a proposal in the pool: a G key (a wallet, a keystore key) or a passkey. */
export type ActingSigner =
  | { readonly kind: "g-key"; readonly address: string }
  | {
      readonly kind: "passkey";
      readonly passkey: { readonly verifier: string; readonly keyDataHex: string };
    };

/**
 * The stored signer identity of the approval this signer gave the proposal, or undefined when it
 * gave none. A G key counts through every way it can approve: a classic signature, an Ed25519
 * signer of a smart account, a delegated signer. This is what the pool is told when an approval
 * is withdrawn; the command line and the web page both ask it.
 */
export function ownApprovalOf(p: Proposal, who: ActingSigner): string | undefined {
  if (who.kind === "passkey") {
    const id = `external:${who.passkey.verifier}:${who.passkey.keyDataHex}`;
    return p.approvals.some((a) => a.signer === id) ? id : undefined;
  }
  const raw = toHex(StrKey.decodeEd25519PublicKey(who.address));
  for (const a of p.approvals) {
    const mine =
      a.data.scheme === "classic"
        ? a.signer === who.address
        : a.data.approval.kind === "ed25519"
          ? a.data.approval.publicKey === raw
          : a.data.approval.kind === "delegated" && a.data.approval.address === who.address;
    if (mine) return a.signer;
  }
  return undefined;
}
