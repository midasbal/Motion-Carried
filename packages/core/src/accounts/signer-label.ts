import { StrKey } from "@stellar/stellar-sdk";
import { fromHex, toHex } from "../bytes.js";
import { signerName } from "./approver.js";
import { passkeyLongCheck } from "./passkey-signer.js";
import { type SignerRef, signerId } from "./signers.js";

/**
 * The names a person has given signers where they are looking: a keystore's names by G address on a
 * machine, the names of passkeys registered in a browser by their fingerprint. A treasury itself
 * stores none, so a screen without any shows the stable form alone.
 */
export interface SignerNames {
  /** By the G address of a key. */
  readonly byAddress?: (address: string) => string | undefined;
  /** By the stored identity of a signer (`signerId`). */
  readonly byId?: ReadonlyMap<string, string>;
  /** By the whole key data of a passkey, in hex: the label's eight characters name a key, they are not its identity. */
  readonly byKeyData?: ReadonlyMap<string, string>;
}

/** How a passkey is named wherever it is shown: the word and its eight character fingerprint. */
export const passkeyLabel = (fingerprint: string): string => `passkey ${fingerprint}`;

/**
 * The one label a signer carries on every screen of the app and the command line: the name the
 * person gave it when there is one, then the stable form (a passkey's eight character fingerprint, a
 * key's G address, an account's address). A page or a command never makes up its own.
 */
export function signerLabel(s: SignerRef, names: SignerNames = {}): string {
  const base = signerName(s);
  const name = nameOf(s, names);
  return name === undefined ? base : `${name} (${base})`;
}

function nameOf(s: SignerRef, names: SignerNames): string | undefined {
  const byId = names.byId?.get(signerId(s));
  if (byId !== undefined) return byId;
  if (s.kind === "delegated") return names.byAddress?.(s.address);
  if (s.keyData.length === 32) {
    return names.byAddress?.(StrKey.encodeEd25519PublicKey(s.keyData as never));
  }
  return names.byKeyData?.get(toHex(s.keyData));
}

/** True for a passkey signer: the one kind whose name is a short fingerprint. */
const isPasskey = (s: SignerRef): s is Extract<SignerRef, { kind: "external" }> =>
  s.kind === "external" && /^passkey [0-9a-f]{8}$/.test(signerName(s));

/**
 * A signer's label with, for a passkey, the longer check to read to its owner. For screens only:
 * the plain `signerLabel` is what plans, proposal labels and ids are made of, and it stays the short
 * name.
 */
export function signerLabelChecked(s: SignerRef, names: SignerNames = {}): string {
  const label = signerLabel(s, names);
  return isPasskey(s) ? `${label} [check ${passkeyLongCheck(s.keyData)}]` : label;
}

/** The check of a stored signer id (`external:VERIFIER:HEX`) appended to its text when it is a passkey; the text unchanged otherwise. */
export function withStoredCheck(signer: string, text: string): string {
  const ref = refOfId(signer);
  return ref !== undefined && isPasskey(ref)
    ? `${text} [check ${passkeyLongCheck(ref.keyData)}]`
    : text;
}

/** The signer of an approval as stored (a classic key's G address, or the text of `signerId`), labelled the same way. */
export function storedSignerLabel(signer: string, names: SignerNames = {}): string {
  if (StrKey.isValidEd25519PublicKey(signer)) {
    const name = names.byAddress?.(signer) ?? names.byId?.get(signer);
    return name === undefined ? signer : `${name} (${signer})`;
  }
  const ref = refOfId(signer);
  return ref === undefined ? signer : signerLabel(ref, names);
}

function refOfId(id: string): SignerRef | undefined {
  const delegated = /^delegated:([GC][A-Z2-7]{55})$/.exec(id)?.[1];
  if (delegated !== undefined) return { kind: "delegated", address: delegated };
  const external = /^external:(C[A-Z2-7]{55}):((?:[0-9a-f]{2})+)$/.exec(id);
  if (!external) return undefined;
  return {
    kind: "external",
    verifier: external[1] as string,
    keyData: fromHex(external[2] as string),
  };
}

/** A signer that can sign a message for the pool (a key or a passkey of a treasury), labelled as a signer is everywhere. */
export function messageSignerLabel(
  s:
    | { readonly kind: "g-key"; readonly address: string }
    | {
        readonly kind: "passkey";
        readonly passkey: { readonly verifier: string; readonly keyDataHex: string };
      },
  names: SignerNames = {},
): string {
  if (s.kind === "g-key") return storedSignerLabel(s.address, names);
  return signerLabel(
    { kind: "external", verifier: s.passkey.verifier, keyData: fromHex(s.passkey.keyDataHex) },
    names,
  );
}

/** `messageSignerLabel` with a passkey's longer check, for screens. */
export function messageSignerLabelChecked(
  s: Parameters<typeof messageSignerLabel>[0],
  names: SignerNames = {},
): string {
  const text = messageSignerLabel(s, names);
  return s.kind === "passkey"
    ? withStoredCheck(`external:${s.passkey.verifier}:${s.passkey.keyDataHex}`, text)
    : text;
}

/**
 * The lines that tell people how to be sure two of them hold the same passkey: each passkey's name
 * and its longer check, to be read to its owner on another channel. Empty when no signer is a
 * passkey. Screens only; no plan, proposal or signed message contains them.
 */
export function passkeyCheckLines(
  signers: readonly SignerRef[],
  names: SignerNames = {},
): string[] {
  const seen = new Set<string>();
  const rows: string[] = [];
  for (const s of signers) {
    if (!isPasskey(s)) continue;
    const key = toHex(s.keyData);
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(`  ${signerLabel(s, names)}: ${passkeyLongCheck(s.keyData)}`);
  }
  return rows.length === 0
    ? []
    : [
        'Passkey checks. The eight characters after "passkey" are only a name. To be sure you and a teammate hold the same passkey, read each other the longer check below on another channel (a call or a message):',
        ...rows,
      ];
}
