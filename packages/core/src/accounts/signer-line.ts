import { StrKey } from "@stellar/stellar-sdk";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import { isPasskeySignerText, parsePasskeySignerText } from "./passkey-signer.js";
import { passkeyLabel } from "./signer-label.js";
import { delegatedSigner, ed25519Signer, externalSigner, type SignerRef } from "./signers.js";

/** A signer written as one line of text, resolved: what it is and how it is shown back. */
export interface SignerLine {
  readonly ref: SignerRef;
  /** How the signer is written back to the person: the whole address, or "passkey" and its check. */
  readonly label: string;
  /** The G address behind an Ed25519 or delegated signer; a passkey has none. */
  readonly address?: string;
}

/**
 * The forms of a signer that need no keystore, written the same on the command line and on the
 * page: `passkey:...` (from the passkey page), `ed25519:G...` (someone's own key) and `delegated:G...`
 * (an account that authorizes for itself, such as a wallet or a multisig). Returns undefined for text
 * that is none of these (the command line then looks for a key name); throws a sentence for a line
 * that is one of them but wrong, or a bare address, which does not say how it signs.
 */
export function parseSignerLine(text: string): SignerLine | undefined {
  const t = text.trim();
  if (isPasskeySignerText(t)) {
    const passkey = parsePasskeySignerText(t);
    return {
      ref: externalSigner(TESTNET_CONTRACTS.webauthnVerifier, passkey.keyData),
      label: passkeyLabel(passkey.fingerprint),
    };
  }
  const prefixed = /^(ed25519|delegated):(.+)$/.exec(t);
  if (prefixed) {
    const address = (prefixed[2] as string).trim();
    if (!StrKey.isValidEd25519PublicKey(address)) {
      throw new Error(`"${address}" is not a G address (a public key starting with G).`);
    }
    return prefixed[1] === "ed25519"
      ? {
          ref: ed25519Signer(
            TESTNET_CONTRACTS.ed25519Verifier,
            StrKey.decodeEd25519PublicKey(address),
          ),
          label: address,
          address,
        }
      : { ref: delegatedSigner(address), label: address, address };
  }
  if (StrKey.isValidEd25519PublicKey(t)) {
    throw new Error(
      `"${t}" is a bare address. Say how it signs: ed25519:${t} (a key that signs for itself) or delegated:${t} (an account that authorizes for itself, such as a wallet or a multisig).`,
    );
  }
  return undefined;
}
