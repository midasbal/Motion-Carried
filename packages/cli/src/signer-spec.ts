// How a person names a signer on the command line, once, for create and govern.
import {
  delegatedSigner,
  ed25519Signer,
  externalSigner,
  isPasskeySignerText,
  parsePasskeySignerText,
  type SignerRef,
  TESTNET_CONTRACTS,
} from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import { UsageError } from "./args.js";
import { describeKey, validName } from "./keystore.js";

export interface SignerSpec {
  readonly ref: SignerRef;
  /** How the signer is written back to the person: the name they gave, or the whole address. */
  readonly label: string;
  /** Set when the signer is a key in the local keystore, so this machine can sign for it. */
  readonly keyName?: string;
  /** The G address behind an Ed25519 or delegated signer; a passkey has none. */
  readonly address?: string;
}

/**
 * One signer, in one of four forms:
 *   NAME              a key in the local keystore (an Ed25519 signer of the shared verifier)
 *   ed25519:G...      someone else's public key (an Ed25519 signer; this machine cannot sign for it)
 *   delegated:G...    a G account that authorizes for itself (a Delegated signer)
 *   passkey:...         a passkey, as the web app's passkey page writes it (its device signs for it)
 * A classic multisig account is a delegated signer too; `--signer-classic G...` says so on purpose.
 */
export function parseSignerSpec(text: string, keysDir: string): SignerSpec {
  const t = text.trim();
  if (isPasskeySignerText(t)) {
    let passkey: ReturnType<typeof parsePasskeySignerText>;
    try {
      passkey = parsePasskeySignerText(t);
    } catch (e) {
      throw new UsageError(e instanceof Error ? e.message : String(e));
    }
    return {
      ref: externalSigner(TESTNET_CONTRACTS.webauthnVerifier, passkey.keyData),
      label: `passkey ${passkey.fingerprint}`,
    };
  }
  const prefixed = /^(ed25519|delegated):(.+)$/.exec(t);
  if (prefixed) {
    const address = (prefixed[2] as string).trim();
    if (!StrKey.isValidEd25519PublicKey(address)) {
      throw new UsageError(`"${address}" is not a G address (a public key starting with G).`);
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
    throw new UsageError(
      `"${t}" is a bare address. Say how it signs: ed25519:${t} (a key that signs for itself) or delegated:${t} (an account that authorizes for itself, such as a multisig).`,
    );
  }
  let name: string;
  try {
    name = validName(t);
  } catch {
    throw new UsageError(
      `"${t}" is not a signer. Give a key name from carried key list, ed25519:G..., delegated:G... or passkey:... (from the web app's passkey page).`,
    );
  }
  let info: ReturnType<typeof describeKey>;
  try {
    info = describeKey(keysDir, name);
  } catch {
    throw new UsageError(
      `There is no key named "${name}" in the keystore. Make one with carried key new ${name}, or give ed25519:G... for someone else's key.`,
    );
  }
  return {
    ref: ed25519Signer(
      TESTNET_CONTRACTS.ed25519Verifier,
      StrKey.decodeEd25519PublicKey(info.publicKey),
    ),
    label: name,
    keyName: name,
    address: info.publicKey,
  };
}
