import { StrKey, xdr } from "@stellar/stellar-sdk";
import { type AuditPack, parseAuditPack } from "./books/audit.js";
import { BUNDLE_FORMAT } from "./pool/bundle.js";
import { PROPOSAL_ID_PATTERN } from "./pool/wire.js";

/**
 * What a person pasted or dropped into the one "verify anything" box, named by its shape. Nothing
 * here reads a network or checks a signature: a recognised proposal file or audit pack is still
 * verified by `parseBundle` and `verifyAuditPack`, and an id is still looked up and verified.
 */
export type Recognised =
  /**
   * 64 hex characters: a proposal id and a transaction hash look alike, so the caller looks the
   * proposal up in the pool first and falls back to the transaction. Lower case.
   */
  | { readonly kind: "proposal-or-transaction-id"; readonly id: string }
  | { readonly kind: "treasury"; readonly address: string; readonly classic: boolean }
  /** The base64 of a transaction envelope (a classic payout, or what a wallet shows). */
  | { readonly kind: "transaction-xdr"; readonly xdr: string }
  /** A proposal file exported by the CLI; its text goes to `parseBundle`. */
  | { readonly kind: "proposal-bundle"; readonly text: string }
  | { readonly kind: "audit-pack"; readonly pack: AuditPack }
  | { readonly kind: "unknown"; readonly reason: string };

const unknown = (reason: string): Recognised => ({ kind: "unknown", reason });

const SECRET_REASON =
  "This looks like a secret key. Never paste one anywhere; nothing was done with it.";

function jsonKind(text: string): Recognised {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return unknown("This looks like a file but it is not JSON, so it is not a proposal or a pack.");
  }
  const format = (raw as { format?: unknown } | null)?.format;
  if (format === BUNDLE_FORMAT) return { kind: "proposal-bundle", text };
  try {
    return { kind: "audit-pack", pack: parseAuditPack(text) };
  } catch (e) {
    return unknown(e instanceof Error ? e.message : String(e));
  }
}

function xdrKind(text: string): Recognised | undefined {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text) || text.length % 4 !== 0) return undefined;
  try {
    xdr.TransactionEnvelope.fromXDR(text, "base64");
    return { kind: "transaction-xdr", xdr: text };
  } catch {
    return undefined;
  }
}

/** Name what was given, or say plainly why it is none of the things that can be verified. */
export function recognise(input: string): Recognised {
  const text = input.trim();
  if (text === "") return unknown("Nothing was given.");
  if (StrKey.isValidEd25519SecretSeed(text)) return unknown(SECRET_REASON);
  if (text.startsWith("{")) return jsonKind(text);
  const id = text.toLowerCase();
  if (PROPOSAL_ID_PATTERN.test(id)) return { kind: "proposal-or-transaction-id", id };
  if (StrKey.isValidEd25519PublicKey(text))
    return { kind: "treasury", address: text, classic: true };
  if (StrKey.isValidContract(text)) return { kind: "treasury", address: text, classic: false };
  if (StrKey.isValidMed25519PublicKey(text)) {
    return unknown(
      "This is a muxed address. Give the account it belongs to (the G address) or a treasury contract (C...).",
    );
  }
  const envelope = xdrKind(text);
  if (envelope) return envelope;
  return unknown(
    "This is not a proposal id or transaction hash (64 hex characters), a treasury address (G... or C...), a transaction (base64 XDR), a proposal file or an audit pack.",
  );
}
