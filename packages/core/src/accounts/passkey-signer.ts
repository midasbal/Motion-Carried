import { hash } from "@stellar/stellar-sdk";
import { fromHex, toHex } from "../bytes.js";
import { MAX_KEY_DATA_BYTES, type PasskeyCredential } from "./passkey.js";
import { webAuthnKeyData } from "./webauthn.js";

/**
 * A passkey signer written as one line of text, so it can be carried from the device that holds the
 * passkey to the machine that creates or changes a treasury. It holds the public key and the
 * credential id, both public, and a short check of them: a line that was cut or mistyped is refused,
 * and two people can compare the check to know they hold the same passkey.
 */

const PREFIX = "passkey:";

/** Eight hex characters of the hash of the key data: what a person compares. */
export const passkeyFingerprint = (keyData: Uint8Array): string =>
  toHex(new Uint8Array(hash(keyData))).slice(0, 8);

/**
 * Twenty hex characters of the same hash, in four groups of five, for people to read to each other:
 * display text only. The eight character form above is the name a passkey carries wherever it is
 * hashed or signed (a plan, a proposal's label and id); this longer form never enters any of them.
 */
export const passkeyLongCheck = (keyData: Uint8Array): string => {
  const hex = toHex(new Uint8Array(hash(keyData))).slice(0, 20);
  return [0, 5, 10, 15].map((i) => hex.slice(i, i + 5)).join(" ");
};

/** The sentence that goes next to a passkey's name where people compare passkeys. */
export const passkeyCheckText = (keyData: Uint8Array): string =>
  `check to compare with its owner on another channel: ${passkeyLongCheck(keyData)}`;

export function passkeySignerText(c: PasskeyCredential): string {
  const keyData = webAuthnKeyData(c.publicKey65, c.credentialId);
  return `${PREFIX}${toHex(keyData)}-${passkeyFingerprint(keyData)}`;
}

export const isPasskeySignerText = (text: string): boolean => text.trim().startsWith(PREFIX);

export function parsePasskeySignerText(text: string): {
  readonly keyData: Uint8Array;
  readonly fingerprint: string;
} {
  const t = text.trim();
  const match = /^passkey:([0-9a-f]+)-([0-9a-f]{8})$/.exec(t);
  const hex = match?.[1];
  const check = match?.[2];
  if (hex === undefined || check === undefined || hex.length % 2 !== 0) {
    throw new Error(
      "This is not a whole passkey signer line. Copy all of it, from passkey: to the end, from the page that registered the passkey.",
    );
  }
  const keyData = fromHex(hex);
  if (keyData.length <= 65 || keyData.length > MAX_KEY_DATA_BYTES || keyData[0] !== 0x04) {
    throw new Error("This passkey signer line does not hold a passkey's public key and id.");
  }
  if (passkeyFingerprint(keyData) !== check) {
    throw new Error(
      "This passkey signer line does not match its check: a character was changed or lost. Copy it again.",
    );
  }
  return { keyData, fingerprint: check };
}
