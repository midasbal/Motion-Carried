import { StrKey } from "@stellar/stellar-sdk";

/** What the address box in the header does with what was typed: a path inside the app, or one sentence. */
export type Entry = { readonly path: string } | { readonly problem: string };

/** The treasury page of a valid smart (C...) or classic (G...) address; anything else is refused in one sentence. */
export function treasuryEntry(text: string): Entry {
  const address = text.trim();
  if (address === "") {
    return {
      problem:
        "Type the address of a treasury: a smart account (C...) or a classic account (G...).",
    };
  }
  if (StrKey.isValidContract(address) || StrKey.isValidEd25519PublicKey(address)) {
    return { path: `/treasury/${encodeURIComponent(address)}` };
  }
  return {
    problem:
      "That is not a treasury address: a smart account starts with C and a classic account with G, and each is 56 characters with a valid check.",
  };
}
