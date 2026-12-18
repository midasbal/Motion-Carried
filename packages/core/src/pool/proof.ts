import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { sha256 } from "../accounts/digest.js";
import { fromHex, toHex, utf8 } from "../bytes.js";
import type { NetworkName } from "../network.js";
import type { ActionProof, ProposerProof } from "./wire.js";

/** SEP-53: a message is signed as sha256("Stellar Signed Message:\n" + message). */
export const SEP53_PREFIX = "Stellar Signed Message:\n";

/**
 * The text a creator signs. A wallet shows it to the person, so it says what it is for.
 * It names the proposal id, which already commits to every payee and amount.
 */
export function proposerMessage(p: {
  readonly id: string;
  readonly network: NetworkName;
  readonly treasury: string;
}): string {
  return `Motion Carried proposal ${p.id} on ${p.network} for ${p.treasury}`;
}

/** What a signer signs to cancel a proposal in the pool. */
export function cancelMessage(p: {
  readonly id: string;
  readonly network: NetworkName;
  readonly treasury: string;
}): string {
  return `Motion Carried cancel proposal ${p.id} on ${p.network} for ${p.treasury}`;
}

/** What a signer signs to withdraw their approval of a proposal from the pool. */
export function withdrawMessage(p: {
  readonly id: string;
  readonly network: NetworkName;
  readonly treasury: string;
}): string {
  return `Motion Carried withdraw approval of proposal ${p.id} on ${p.network} for ${p.treasury}`;
}

export function sep53Hash(message: string): Uint8Array {
  return sha256(utf8(SEP53_PREFIX + message));
}

/** Prove control of a G key as the creator of a proposal. */
export function signProposer(
  p: { readonly id: string; readonly network: NetworkName; readonly treasury: string },
  keypair: Keypair,
): ProposerProof {
  return {
    kind: "ed25519",
    publicKey: keypair.publicKey(),
    signature: toHex(keypair.sign(sep53Hash(proposerMessage(p)))),
  };
}

/** What a proof states, once its mathematics checks out. */
export interface ProofCheck {
  readonly ok: boolean;
  readonly reason?: string;
}

/**
 * Check the cryptography of a proposer proof and that it names the proposal's creator. An
 * approval proof is checked by the caller against the approvals it travels with; here it only
 * has to name the creator. Whether the signer is a current signer of the treasury is a separate
 * check against the chain (membership.ts).
 */
export function checkProposerProof(
  p: {
    readonly id: string;
    readonly network: NetworkName;
    readonly treasury: string;
    readonly creator: string;
  },
  proof: ProposerProof,
): ProofCheck {
  if (proof.kind === "approval") {
    if (proof.signer !== p.creator) {
      return { ok: false, reason: "The proof names a different signer than the creator" };
    }
    return { ok: true };
  }
  if (proof.kind !== "ed25519") return { ok: false, reason: "Unknown kind of proof" };
  if (!StrKey.isValidEd25519PublicKey(proof.publicKey)) {
    return { ok: false, reason: "The proof's public key is not a valid G address" };
  }
  if (proof.publicKey !== p.creator) {
    return { ok: false, reason: "The proof is by a different key than the creator" };
  }
  if (!/^[0-9a-f]{128}$/.test(proof.signature)) {
    return { ok: false, reason: "The proof's signature is not 64 bytes of hex" };
  }
  const valid = Keypair.fromPublicKey(proof.publicKey).verify(
    sep53Hash(proposerMessage(p)),
    fromHex(proof.signature),
  );
  return valid ? { ok: true } : { ok: false, reason: "The proof's signature does not verify" };
}

/** Sign a cancel or withdraw message with a G key. */
export function signAction(
  kind: "cancel" | "withdraw",
  p: { readonly id: string; readonly network: NetworkName; readonly treasury: string },
  keypair: Keypair,
): ActionProof {
  const message = kind === "cancel" ? cancelMessage(p) : withdrawMessage(p);
  return {
    publicKey: keypair.publicKey(),
    signature: toHex(keypair.sign(sep53Hash(message))),
  };
}

/** Check the mathematics of a cancel or withdraw proof. Membership is a separate check against the chain. */
export function checkActionProof(
  kind: "cancel" | "withdraw",
  p: { readonly id: string; readonly network: NetworkName; readonly treasury: string },
  proof: ActionProof,
): ProofCheck {
  if (!StrKey.isValidEd25519PublicKey(proof.publicKey)) {
    return { ok: false, reason: "The proof's public key is not a valid G address" };
  }
  if (!/^[0-9a-f]{128}$/.test(proof.signature)) {
    return { ok: false, reason: "The proof's signature is not 64 bytes of hex" };
  }
  const message = kind === "cancel" ? cancelMessage(p) : withdrawMessage(p);
  const valid = Keypair.fromPublicKey(proof.publicKey).verify(
    sep53Hash(message),
    fromHex(proof.signature),
  );
  return valid ? { ok: true } : { ok: false, reason: "The proof's signature does not verify" };
}
