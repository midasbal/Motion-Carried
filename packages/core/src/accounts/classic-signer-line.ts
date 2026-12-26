import { StrKey } from "@stellar/stellar-sdk";

/** One line naming a signer of a classic account, read the same by the command line and by the page. */
export type ClassicSignerLine =
  | { readonly kind: "key"; readonly key: string; readonly weight: number }
  | { readonly kind: "name"; readonly name: string; readonly weight: number }
  | { readonly kind: "refused"; readonly problem: string };

/**
 * One signer of a classic account: `G...:WEIGHT` (a public key) or `NAME:WEIGHT` (a key in the
 * keystore of the command line, which a page does not have). The weight is a whole number from 1 to
 * 255 written in digits, and is 1 when left out. A classic signer is a plain key: there is no
 * verifier and no delegation. This is the one reader of such lines: the command line looks a name up
 * in its keystore, a page asks for the address instead, and both refuse the same lines.
 */
export function parseClassicSignerLine(text: string): ClassicSignerLine {
  const t = text.trim();
  const at = t.lastIndexOf(":");
  const hasWeight = at > 0 && /^\d+$/.test(t.slice(at + 1));
  const body = hasWeight ? t.slice(0, at) : t;
  const weight = hasWeight ? Number(t.slice(at + 1)) : 1;
  if (at > 0 && !hasWeight && !StrKey.isValidEd25519PublicKey(t)) {
    return {
      kind: "refused",
      problem: `"${t}" is not a signer. Write NAME:WEIGHT or G...:WEIGHT, for example ana:1 or G...:1 (the weight is a whole number from 1 to 255).`,
    };
  }
  if (hasWeight && (weight < 1 || weight > 255)) {
    return {
      kind: "refused",
      problem: `The weight in "${t}" must be a whole number from 1 to 255.`,
    };
  }
  if (StrKey.isValidEd25519PublicKey(body)) return { kind: "key", key: body, weight };
  if (/^(ed25519|delegated):/.test(body)) {
    return {
      kind: "refused",
      problem: `"${t}": a classic multisig takes plain keys, written G...:WEIGHT. The ed25519: and delegated: forms are for a smart treasury.`,
    };
  }
  if (/^[A-Z0-9]{56}$/.test(body)) {
    return {
      kind: "refused",
      problem: `"${body}" is not a valid G address (check it for a typing mistake).`,
    };
  }
  return { kind: "name", name: body, weight };
}
