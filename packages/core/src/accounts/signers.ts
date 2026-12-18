import { Address, type xdr } from "@stellar/stellar-sdk";
import { toHex } from "../bytes.js";
import { address, bytes, scMap, scStruct, sym, u32, vec } from "../scval.js";

/**
 * A signer of an OpenZeppelin account rule. Delegated signers are other accounts
 * (a G key, or any account that can authorize itself); external signers are a
 * verifier contract plus key data (an Ed25519 key, or a passkey).
 */
export type SignerRef =
  | { readonly kind: "delegated"; readonly address: string }
  | { readonly kind: "external"; readonly verifier: string; readonly keyData: Uint8Array };

export const delegatedSigner = (addr: string): SignerRef => {
  new Address(addr); // throws on a malformed address
  return { kind: "delegated", address: addr };
};

export const externalSigner = (verifier: string, keyData: Uint8Array): SignerRef => {
  new Address(verifier);
  return { kind: "external", verifier, keyData };
};

/** Signer as the contract type `Signer`: a vector tagged with the variant name. */
export function signerScVal(s: SignerRef): xdr.ScVal {
  return s.kind === "delegated"
    ? vec([sym("Delegated"), address(s.address)])
    : vec([sym("External"), address(s.verifier), bytes(s.keyData)]);
}

/** Stable text identity, for de-duplication and display. */
export function signerId(s: SignerRef): string {
  return s.kind === "delegated"
    ? `delegated:${s.address}`
    : `external:${s.verifier}:${toHex(s.keyData)}`;
}

export interface SignerSignature {
  readonly signer: SignerRef;
  /**
   * Raw signature bytes for an external signer. Delegated signers authorize
   * through their own nested entry, so their bytes here are empty.
   */
  readonly signature: Uint8Array;
}

/**
 * The signature argument of the account's authorization entry:
 * `AuthPayload { context_rule_ids, signers: Map<Signer, Bytes> }`.
 *
 * The map must be in host order: `Delegated` before `External`, then by verifier
 * address, then key bytes by content. Sorting by XDR bytes (which start with a
 * length prefix) gives the same answer for most signer sets but a different one
 * when key data has different lengths (an Ed25519 key next to a passkey), and the
 * network rejects the wrong order with `Error(Object, InvalidInput)` (testnet).
 */
export function encodeAuthPayload(
  ruleIds: readonly number[],
  signatures: readonly SignerSignature[],
): xdr.ScVal {
  const seen = new Set<string>();
  for (const s of signatures) {
    const id = signerId(s.signer);
    if (seen.has(id)) throw new Error(`The signer ${id} appears twice in one signature set`);
    seen.add(id);
    if (s.signer.kind === "external" && s.signature.length === 0) {
      throw new Error("An external signer needs a signature");
    }
  }
  return scStruct({
    context_rule_ids: vec(ruleIds.map(u32)),
    signers: scMap(signatures.map((s) => [signerScVal(s.signer), bytes(s.signature)] as const)),
  });
}

/** Ed25519 key as a signer of the shared Ed25519 verifier. */
export const ed25519Signer = (verifier: string, publicKey: Uint8Array): SignerRef => {
  if (publicKey.length !== 32) throw new Error("An Ed25519 public key is 32 bytes");
  return externalSigner(verifier, publicKey);
};
