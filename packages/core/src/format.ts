import { describeRecipient } from "./accounts/payout.js";

/**
 * An abbreviation for listings and summaries, where nothing is being confirmed. It is not enough
 * to tell two addresses apart (about 45 bits are shown), so it is never used on a line a person
 * confirms or signs on: those carry the whole address.
 */
export const short = (a: string): string =>
  a.length > 14 ? `${a.slice(0, 6)}...${a.slice(-4)}` : a;

/** A rough wait in words. */
export const approxTime = (seconds: number): string => {
  if (seconds < 90) return "about a minute";
  if (seconds < 5400) return `about ${Math.round(seconds / 60)} minutes`;
  if (seconds < 172800) return `about ${(seconds / 3600).toFixed(1)} hours`;
  return `about ${(seconds / 86400).toFixed(1)} days`;
};

/**
 * One value of a decoded line in full, next to the text the line shows. A consumer that needs the
 * exact address or key reads `full`. `short` is for listings; a screen a person confirms on prints
 * `full` (the CLI does this under every line).
 */
export interface DecodedValue {
  readonly role:
    | "payee"
    | "token"
    | "contract"
    | "signer"
    | "spender"
    | "account"
    | "asset-issuer"
    | "hash"
    | "policy";
  /** The complete address, key or hash. */
  readonly full: string;
  /** Abbreviated form for display. */
  readonly short: string;
  /** Plain-language kind, for example "Ed25519 key" or "passkey". */
  readonly label?: string;
  /** For a payee: the G or C address that receives the funds, without any muxed id. */
  readonly base?: string;
  /** For a muxed payee: the id, as digits. It only labels the payment. */
  readonly muxId?: string;
}

/** A value with no shorter form needed. */
export const fullValue = (
  role: DecodedValue["role"],
  full: string,
  label?: string,
): DecodedValue => ({
  role,
  full,
  short: short(full),
  ...(label === undefined ? {} : { label }),
});

/** Structured form of a recipient: the full input, the receiving address and any muxed id. */
export function recipient(to: string): DecodedValue {
  try {
    const r = describeRecipient(to);
    return {
      role: "payee",
      full: to,
      short: short(r.base),
      base: r.base,
      label: r.kind,
      ...(r.muxId === undefined ? {} : { muxId: r.muxId.toString() }),
    };
  } catch {
    return { role: "payee", full: to, short: to };
  }
}

/**
 * A recipient as one line of text: the whole receiving address (a payee is what a signer must be
 * able to compare character by character) with any muxed id spelled out.
 */
export function recipientText(to: string): string {
  try {
    const r = describeRecipient(to);
    const base = r.base;
    const kind = r.kind === "contract" || r.kind === "muxed-contract" ? "contract " : "";
    return r.muxId === undefined
      ? `${kind}${base}`
      : `${kind}${base} (muxed id ${r.muxId}, the id only labels the payment)`;
  } catch {
    return to;
  }
}
