import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { type PasskeyOrigins, passkeyContextProblem } from "../accounts/approvals.js";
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

/** The signer id of a passkey proof: the verifier and the key data, as a rule lists the signer. */
export const passkeyProofId = (p: {
  readonly verifier: string;
  readonly keyData: string;
}): string => `external:${p.verifier}:${p.keyData}`;

/**
 * What a signer signs to cancel a proposal in the pool. It carries the time it was made (`at`,
 * unix seconds): the pool refuses a proof whose time is far from its own clock and accepts each
 * proof once, so a copy of it cannot be replayed later.
 */
export function cancelMessage(p: {
  readonly id: string;
  readonly network: NetworkName;
  readonly treasury: string;
  readonly at: number;
}): string {
  return `Motion Carried cancel proposal ${p.id} on ${p.network} for ${p.treasury} at ${p.at}`;
}

/** What a signer signs to withdraw their approval of a proposal from the pool. Carries its time like a cancel. */
export function withdrawMessage(p: {
  readonly id: string;
  readonly network: NetworkName;
  readonly treasury: string;
  readonly at: number;
}): string {
  return `Motion Carried withdraw approval of proposal ${p.id} on ${p.network} for ${p.treasury} at ${p.at}`;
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

/** The challenge a passkey signs to prove it is the creator of a proposal: the SEP-53 hash of its proposer message. */
export const proposerChallenge = (p: {
  readonly id: string;
  readonly network: NetworkName;
  readonly treasury: string;
}): Uint8Array => messageChallenge(proposerMessage(p));

/**
 * The proposer proof of a passkey signer, from the browser's answer to a request whose challenge is
 * `proposerChallenge`. It is checked here, as an approval's answer is, before it is ever posted.
 */
export function proposerProofFromAssertion(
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
  return proofFromAssertion(proposerMessage(p), credential, verifier, response, expect);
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

type ActionTarget = {
  readonly id: string;
  readonly network: NetworkName;
  readonly treasury: string;
  /** Unix seconds when the proof is made. */
  readonly at: number;
};

const actionMessage = (kind: "cancel" | "withdraw", p: ActionTarget): string =>
  kind === "cancel" ? cancelMessage(p) : withdrawMessage(p);

/** Sign any message with a G key, as a proof of the same form cancel and withdraw use. */
export function signMessage(message: string, keypair: Keypair): GKeyActionProof {
  return {
    publicKey: keypair.publicKey(),
    signature: toHex(keypair.sign(sep53Hash(message))),
  };
}

/** Sign a cancel or withdraw message with a G key. */
export function signAction(
  kind: "cancel" | "withdraw",
  p: ActionTarget,
  keypair: Keypair,
): GKeyActionProof {
  return signMessage(actionMessage(kind, p), keypair);
}

/** The challenge a passkey signs for a message: its SEP-53 hash. */
export const messageChallenge = (message: string): Uint8Array => sep53Hash(message);

/** The challenge a passkey signs for a cancel or withdraw: the hash of the action message. */
export const actionChallenge = (kind: "cancel" | "withdraw", p: ActionTarget): Uint8Array =>
  messageChallenge(actionMessage(kind, p));

/**
 * Turn a passkey answer into a proof over a message, after checking here that it is for this
 * message and verifies. The browser asks for an assertion whose challenge is `messageChallenge`.
 */
export async function proofFromAssertion(
  message: string,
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
    digest: messageChallenge(message),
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

/** Turn a passkey answer into a cancel or withdraw proof. */
export function actionProofFromAssertion(
  kind: "cancel" | "withdraw",
  p: ActionTarget,
  credential: { readonly publicKey65: Uint8Array; readonly credentialId: Uint8Array },
  verifier: string,
  response: {
    readonly signature: Uint8Array;
    readonly authenticatorData: Uint8Array;
    readonly clientDataJson: Uint8Array;
  },
  expect?: { readonly rpId: string; readonly origin: string },
): Promise<PasskeyActionProof> {
  return proofFromAssertion(actionMessage(kind, p), credential, verifier, response, expect);
}

/**
 * Check the mathematics of a proof over a message. Membership is a separate check against the
 * chain. A passkey proof is checked like an approval is: the challenge, the flags and the signature.
 * With `passkey` (the sites a service accepts passkey proofs from) it must also have been made on
 * one of those sites, the same rule approvals follow; the chain's verifier does not look at that.
 */
export async function checkMessageProof(
  message: string,
  proof: ActionProof,
  passkey?: PasskeyOrigins,
): Promise<ProofCheck> {
  if (isPasskeyProof(proof)) {
    if (!/^[0-9a-f]{130,512}$/.test(proof.keyData) || proof.keyData.length % 2 !== 0) {
      return { ok: false, reason: "The passkey key data is malformed" };
    }
    if (!/^[0-9a-f]+$/.test(proof.signature) || proof.signature.length > 4096) {
      return { ok: false, reason: "The passkey signature is malformed" };
    }
    const wrongSite = passkey ? passkeyContextProblem(proof, passkey) : undefined;
    if (wrongSite) return { ok: false, reason: wrongSite };
    try {
      const key = fromHex(proof.keyData);
      const check = await verifyWebAuthnAssertion({
        publicKey65: key.slice(0, 65),
        digest: messageChallenge(message),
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
    sep53Hash(message),
    fromHex(proof.signature),
  );
  return valid ? { ok: true } : { ok: false, reason: "The proof's signature does not verify" };
}

/**
 * `checkProposerProof` for every kind of proof, a passkey's included (which takes WebCrypto, so it
 * answers later). A passkey proof must be over this proposal's own message, must verify, and must be
 * by the signer the proposal names as its creator; with `passkey` it must also have been made on one
 * of the sites approvals are accepted from. Whether that signer belongs to the treasury is checked
 * against the chain, as for the other kinds.
 */
export async function checkProposerProofAny(
  p: {
    readonly id: string;
    readonly network: NetworkName;
    readonly treasury: string;
    readonly creator: string;
  },
  proof: ProposerProof,
  passkey?: PasskeyOrigins,
): Promise<ProofCheck> {
  if (proof.kind !== "webauthn") return checkProposerProof(p, proof);
  if (passkeyProofId(proof) !== p.creator) {
    return { ok: false, reason: "The proof is by a different passkey than the creator" };
  }
  return checkMessageProof(proposerMessage(p), proof, passkey);
}

/** Check the mathematics of a cancel or withdraw proof. */
export const checkActionProof = (
  kind: "cancel" | "withdraw",
  p: ActionTarget,
  proof: ActionProof,
  passkey?: PasskeyOrigins,
): Promise<ProofCheck> => checkMessageProof(actionMessage(kind, p), proof, passkey);

// ---------------------------------------------------------------- webhooks

export type WebhookAction = "register" | "remove";

/**
 * What a signer signs to register or remove a webhook. It names the action, the network, the
 * treasury, the full digest of the URL (so the proof cannot be reused for another URL) and the time
 * it was made (so a proof goes stale; the pool also accepts each proof only once within that window). The URL itself is not in the message. A removal names the webhook's id, not its URL, so any current signer can remove a hook without ever having seen the URL.
 */
export function webhookMessage(
  action: WebhookAction,
  p: {
    readonly network: NetworkName;
    readonly treasury: string;
    /** For register, the digest of the URL (see webhookUrlDigest); for remove, the id of the webhook, which any signer can read from the list. */
    readonly target: string;
    /** Unix seconds. */
    readonly at: number;
  },
): string {
  return `Motion Carried ${action} webhook ${p.target} on ${p.network} for ${p.treasury} at ${p.at}`;
}

/**
 * The digest a webhook proof is bound to: SHA-256 of the URL in its normalized form (what
 * `new URL(url).toString()` gives), as hex. Registering and signing must use the same string.
 */
export function webhookUrlDigest(url: string): string {
  return toHex(sha256(utf8(new URL(url).toString())));
}

// ---------------------------------------------------------------- private reads

export type ReadAccessAction = "on" | "off" | "issue" | "revoke";

/**
 * What a signer signs to turn private reads on or off, issue a read token or revoke one. It names
 * the action, what it is for (`on` and `off`: none; `issue`: the kind and the life asked for;
 * `revoke`: the token's id), the network, the treasury and the time it was made. A proof is good
 * once and goes stale like a webhook proof.
 */
export function readAccessMessage(
  action: ReadAccessAction,
  p: {
    readonly network: NetworkName;
    readonly treasury: string;
    readonly target: string;
    /** Unix seconds. */
    readonly at: number;
  },
): string {
  return `Motion Carried ${action} private reads ${p.target} on ${p.network} for ${p.treasury} at ${p.at}`;
}

/** What `issue` signs: the kind and the life in seconds. */
export const readTokenTarget = (kind: string, lifetimeSeconds: number): string =>
  `${kind}:${lifetimeSeconds}`;

// ---------------------------------------------------------------- books

/**
 * What a signer signs to change a treasury's books registration: where the books start and which
 * creation transaction (or none) is named. A proof is good once and goes stale like a webhook proof.
 */
export function bookMessage(p: {
  readonly network: NetworkName;
  readonly treasury: string;
  readonly fromLedger: number;
  readonly creationTx: string | undefined;
  /** Unix seconds. */
  readonly at: number;
}): string {
  return `Motion Carried keep books for ${p.treasury} on ${p.network} from ledger ${p.fromLedger} creation ${p.creationTx ?? "none"} at ${p.at}`;
}
