import { StrKey } from "@stellar/stellar-sdk";
import { fromHex } from "../bytes.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import { readSignerRef } from "./decode-support.js";
import { passkeyFingerprint } from "./passkey-signer.js";
import { type SignerRef, signerId } from "./signers.js";

/** Names a person gave their own keys, by public address. A screen without a keystore has none. */
export type AddressNames = (address: string) => string | undefined;

/**
 * An approver as a person reads it. `signer` is the stored identity: the key's G address for a
 * classic account, and for a smart treasury the text of `signerId`. An Ed25519 signer reads as its
 * G address, a delegated signer as its address and a passkey as "passkey" with the eight character
 * check its registration page showed. A signer behind a verifier this program does not know, or
 * text of any other shape, is returned as it is: it is never guessed at.
 */
export function approverName(signer: string, names?: AddressNames): string {
  const named = (address: string): string => {
    const name = names?.(address);
    return name === undefined ? address : `${address} (${name})`;
  };
  if (StrKey.isValidEd25519PublicKey(signer)) return named(signer);
  const delegated = /^delegated:([GC][A-Z2-7]{55})$/.exec(signer)?.[1];
  if (delegated !== undefined) return named(delegated);
  const external = /^external:(C[A-Z2-7]{55}):((?:[0-9a-f]{2})+)$/.exec(signer);
  if (!external) return signer;
  const [, verifier, hex] = external as unknown as [string, string, string];
  const key = fromHex(hex);
  if (verifier === TESTNET_CONTRACTS.ed25519Verifier && key.length === 32) {
    return named(StrKey.encodeEd25519PublicKey(key));
  }
  if (verifier === TESTNET_CONTRACTS.webauthnVerifier && key.length > 65 && key[0] === 0x04) {
    return `passkey ${passkeyFingerprint(key)}`;
  }
  return signer;
}

/**
 * A signer of a smart account as a person reads it, by the same names as the approvals of a
 * proposal: the G address of a key, the fingerprint of a passkey, the address of an account. A
 * signer behind a verifier this program does not know is written out whole.
 */
export function signerName(s: SignerRef): string {
  if (s.kind === "delegated") return `account ${s.address}`;
  const id = signerId(s);
  const name = approverName(id);
  if (name === id) return readSignerRef(s).text;
  return StrKey.isValidEd25519PublicKey(name) ? `${name} (Ed25519 key)` : name;
}
