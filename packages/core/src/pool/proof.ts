import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { sha256 } from "../accounts/digest.js";
import {
  decodeWebAuthnSignature,
  derToRawP256,
  encodeWebAuthnSignature,
  normalizeLowS,
  verifyWebAuthnAssertion,
  webAuthnKeyData,
} from "../accounts/webauthn.js";
import { fromHex, toHex, utf8 } from "../bytes.js";
import type { NetworkName } from "../network.js";
import type { GKeyActionProof } from "./wire.js";
import {
  type ActionProof,
  isPasskeyProof,
  type PasskeyActionProof,
  type ProposerProof,
} from "./wire.js";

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

const actionMessage = (
  kind: "cancel" | "withdraw",
  p: { readonly id: string; readonly network: NetworkName; readonly treasury: string },
): string => (kind === "cancel" ? cancelMessage(p) : withdrawMessage(p));

/** Sign a cancel or withdraw message with a G key. */
export function signAction(
  kind: "cancel" | "withdraw",
  p: { readonly id: string; readonly network: NetworkName; readonly treasury: string },
  keypair: Keypair,
): GKeyActionProof {
  return {
    publicKey: keypair.publicKey(),
    signature: toHex(keypair.sign(sep53Hash(actionMessage(kind, p)))),
  };
}

/** The challenge a passkey signs for a cancel or withdraw: the hash of the action message. */
export const actionChallenge = (
  kind: "cancel" | "withdraw",
  p: { readonly id: string; readonly network: NetworkName; readonly treasury: string },
): Uint8Array => sep53Hash(actionMessage(kind, p));

/**
 * Turn a passkey answer into an action proof, after checking here that it is for this action and
 * verifies. The browser asks for an assertion whose challenge is `actionChallenge`.
 */
export async function actionProofFromAssertion(
  kind: "cancel" | "withdraw",
  p: { readonly id: string; readonly network: NetworkName; readonly treasury: string },
  credential: { readonly publicKey65: Uint8Array; readonly credentialId: Uint8Array },
  verifier: string,
  response: {
    readonly signature: Uint8Array;
    readonly authenticatorData: Uint8Array;
    readonly clientDataJson: Uint8Array;
  },
  expect?: { readonly rpId: string; readonly origin: string },
): Promise<PasskeyActionProof> {
  const assertion = {
    signature: normalizeLowS(
      response.signature.length === 64 ? response.signature : derToRawP256(response.signature),
    ),
    authenticatorData: response.authenticatorData,
    clientDataJson: response.clientDataJson,
  };
  const check = await verifyWebAuthnAssertion({
    publicKey65: credential.publicKey65,
    digest: actionChallenge(kind, p),
    assertion,
    ...(expect ? { expectedRpId: expect.rpId, expectedOrigin: expect.origin } : {}),
  });
  if (!check.valid) throw new Error(`The passkey answer was refused: ${check.reason ?? "invalid"}`);
  return {
    kind: "webauthn",
    verifier,
    keyData: toHex(webAuthnKeyData(credential.publicKey65, credential.credentialId)),
    signature: toHex(encodeWebAuthnSignature(assertion)),
  };
}

/**
 * Check the mathematics of a cancel or withdraw proof. Membership is a separate check against the
 * chain. A passkey proof is checked like an approval is: the challenge, the flags and the signature
 * (the relying party is not known to a pool; the browser and authenticator enforce it).
 */
export async function checkActionProof(
  kind: "cancel" | "withdraw",
  p: { readonly id: string; readonly network: NetworkName; readonly treasury: string },
  proof: ActionProof,
): Promise<ProofCheck> {
  if (isPasskeyProof(proof)) {
    if (!/^[0-9a-f]{130,512}$/.test(proof.keyData) || proof.keyData.length % 2 !== 0) {
      return { ok: false, reason: "The passkey key data is malformed" };
    }
    if (!/^[0-9a-f]+$/.test(proof.signature) || proof.signature.length > 4096) {
      return { ok: false, reason: "The passkey signature is malformed" };
    }
    try {
      const key = fromHex(proof.keyData);
      const check = await verifyWebAuthnAssertion({
        publicKey65: key.slice(0, 65),
        digest: actionChallenge(kind, p),
        assertion: decodeWebAuthnSignature(fromHex(proof.signature)),
      });
      return check.valid ? { ok: true } : { ok: false, reason: check.reason ?? "invalid" };
    } catch (e) {
      return {
        ok: false,
        reason: e instanceof Error ? e.message : "The passkey proof is malformed",
      };
    }
  }
  if (!StrKey.isValidEd25519PublicKey(proof.publicKey)) {
    return { ok: false, reason: "The proof's public key is not a valid G address" };
  }
  if (!/^[0-9a-f]{128}$/.test(proof.signature)) {
    return { ok: false, reason: "The proof's signature is not 64 bytes of hex" };
  }
  const valid = Keypair.fromPublicKey(proof.publicKey).verify(
    sep53Hash(actionMessage(kind, p)),
    fromHex(proof.signature),
  );
  return valid ? { ok: true } : { ok: false, reason: "The proof's signature does not verify" };
}
