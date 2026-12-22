import { Address, StrKey, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { toHex } from "../bytes.js";
import { approxTime, type DecodedValue, fullValue } from "../format.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import { plain } from "../text.js";
import { formatUnits, type Headroom, type UnitFormat } from "./headroom.js";
import { describeRecipient } from "./payout.js";
import type { WasmHashes } from "./pins.js";
import { knownVerifierWasm } from "./registry.js";
import type { RuleView } from "./rules.js";
import type { SignerRef } from "./signers.js";

/**
 * Pieces shared by the decode of calls on the treasury (decode-governance.ts) and the decode of
 * everything else (decode.ts): the result types, the reading of values from a call's arguments and
 * the wording helpers. Text produced here names addresses, keys and hashes in full: shortening is a
 * choice for the screen that renders the structured values, never for text a signer confirms on.
 */

export type DecodeKind = "payout" | "governance" | "power" | "other";

export interface DecodedWarning {
  /** `critical` means the call has no limit of this treasury's own; show it before anything else. */
  readonly severity: "critical" | "warning";
  readonly code: string;
  readonly message: string;
}

/** One thing a line says is paid: the token, the whole receiving address, the amount in base units. */
export interface DecodedPayment {
  /** A token contract, `native`, or `CODE:ISSUER`. */
  readonly token: string;
  readonly payee: string;
  readonly amount: string;
}

export interface DecodedLine {
  readonly depth: number;
  readonly kind: DecodeKind;
  /** Display text. Addresses, keys and hashes are written in full; `values` carries them as data. */
  readonly text: string;
  /** Every address, key or hash the text names, in full. */
  readonly values?: readonly DecodedValue[];
  /** Set on a transfer or payment line, from the same values its text is written from. */
  readonly pays?: DecodedPayment;
}

/** Live facts the decode can use when the caller has them; everything is optional. */
export interface DecodeContext {
  readonly ledger?: number;
  /** Close time (seconds) of that ledger, to give a ledger a date. */
  readonly closeTime?: number;
  readonly ledgerSeconds?: number;
  readonly rules?: readonly RuleView[];
  readonly headroom?: Readonly<Record<number, Headroom>>;
  /** Wasm hashes (hex) of batch payout contracts this product trusts. Defaults to the pinned build. */
  readonly knownBatchWasmHashes?: readonly string[];
  /**
   * The wasm hash (hex) each contract address the proposal names runs on the chain right now (see
   * `readWasmHashes` and `wasmTargets` in pins.ts). With it the decode compares batch contracts with
   * the pinned build, and policies and verifiers with their pinned code, and says so when they differ.
   * Without it the code of those contracts is reported as not checked.
   */
  readonly wasmHashes?: WasmHashes;
}

export type TokenUnits = Readonly<Record<string, UnitFormat>>;

/** What a call on the treasury does to its rules, for the lockout check after every call is read. */
export type Effect =
  | { readonly kind: "remove-rule"; readonly ruleId: number }
  | { readonly kind: "set-expiry"; readonly ruleId: number; readonly ledger: number | null }
  | { readonly kind: "remove-signer"; readonly ruleId: number; readonly signerRegistryId: number }
  | { readonly kind: "add-signer"; readonly ruleId: number; readonly signer: SignerRef }
  | { readonly kind: "remove-policy"; readonly ruleId: number; readonly policyId: number }
  | {
      readonly kind: "add-policy";
      readonly ruleId: number;
      readonly policy: string;
      readonly threshold?: number;
    }
  | {
      readonly kind: "set-threshold";
      readonly ruleId: number;
      readonly policy: string;
      readonly threshold: number;
    }
  | {
      readonly kind: "set-limit";
      readonly ruleId: number;
      readonly policy: string;
      readonly limit: bigint;
    }
  | { readonly kind: "add-rule"; readonly rule: RuleView };

export interface Pieces {
  readonly lines: DecodedLine[];
  readonly warnings: DecodedWarning[];
  /** What the calls on the treasury do to its rules, in order. */
  readonly effects: Effect[];
  /** Policy and verifier contracts the proposal names, to compare with their pinned code. */
  readonly named: { readonly address: string; readonly role: "policy" | "verifier" }[];
  /** True once a rule-changing call was read without the live rules to check it against. */
  uncheckedGovernance: boolean;
  /** Rule ids already reported as unusable, so one cause is not reported twice. */
  readonly flaggedRules: Set<number>;
}

export const newPieces = (): Pieces => ({
  lines: [],
  warnings: [],
  effects: [],
  named: [],
  uncheckedGovernance: false,
  flaggedRules: new Set(),
});

/** What a describer needs about the call it reads. */
export interface CallEnv {
  readonly contract: string;
  readonly fn: string;
  readonly args: readonly xdr.ScVal[];
  readonly account: string;
  readonly units: TokenUnits;
  readonly into: Pieces;
  readonly dctx: DecodeContext;
  /** " Approved under rule N." or empty. */
  readonly under: string;
  push(
    kind: DecodeKind,
    text: string,
    values?: readonly DecodedValue[],
    extraDepth?: number,
    pays?: DecodedPayment,
  ): void;
  warn(severity: DecodedWarning["severity"], code: string, message: string): void;
}

// ---------------------------------------------------------------- reading values

export function addr(v: xdr.ScVal | undefined): string {
  if (!v) return "(missing)";
  try {
    return Address.fromScVal(v).toString();
  } catch {
    return show(v);
  }
}

/** True when the value is an address (an account or a contract), which is what a payee and a token must be. */
export function isAddressValue(v: xdr.ScVal | undefined): boolean {
  return v?.type === "scvAddress";
}

/**
 * The payee of each item of a batch payment list as an address, or undefined where the item has
 * none or it is not an address. Undefined as a whole when the argument is not a list.
 */
export function batchPayees(v: xdr.ScVal | undefined): (string | undefined)[] | undefined {
  if (v?.type !== "scvVec") return undefined;
  return (v.vec ?? []).map((item) => {
    if (item.type !== "scvMap") return undefined;
    const to = (item.map ?? []).find(
      (e) => e.key.type === "scvSymbol" && e.key.sym.toString() === "to",
    );
    return to?.val.type === "scvAddress" ? Address.fromScVal(to.val).toString() : undefined;
  });
}

/** Compact, honest text for any value: bigints as digits, bytes as hex. Never shortened. */
export function show(v: xdr.ScVal): string {
  let native: unknown;
  try {
    native = scValToNative(v);
  } catch {
    return "(unreadable value)";
  }
  const text = JSON.stringify(native, (_k, x: unknown) =>
    typeof x === "bigint" ? x.toString() : x instanceof Uint8Array ? toHex(x) : x,
  );
  // JSON escapes the C0 controls; the direction overrides and C1 controls pass, so they are escaped here.
  return plain(text ?? String(native), { json: true });
}

export function amountOf(v: xdr.ScVal | undefined): bigint | undefined {
  if (!v) return undefined;
  const n = scValToNative(v);
  return typeof n === "bigint" ? n : undefined;
}

export const mapEntries = (v: xdr.ScVal | undefined): readonly xdr.ScMapEntry[] =>
  v?.type === "scvMap" ? (v.map ?? []) : [];

/** The named fields of a contract struct, which is a map keyed by symbols. */
export function structFields(v: xdr.ScVal | undefined): Map<string, xdr.ScVal> {
  const out = new Map<string, xdr.ScVal>();
  for (const e of mapEntries(v)) {
    if (e.key.type === "scvSymbol") out.set(e.key.value, e.val);
  }
  return out;
}

/** A whole number from an argument, or undefined when it is not one. */
export function wholeNumber(v: xdr.ScVal | undefined): number | undefined {
  if (!v) return undefined;
  try {
    const n = scValToNative(v);
    const out = typeof n === "bigint" ? Number(n) : n;
    return typeof out === "number" && Number.isSafeInteger(out) ? out : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------- signers

export interface SignerReading {
  readonly text: string;
  readonly value: DecodedValue;
  /** The signer as the account stores it; absent when the argument could not be read. */
  readonly ref?: SignerRef;
}

/** A signer in full: the whole key or address, so two signers never look alike. */
export function readSigner(raw: unknown): SignerReading {
  if (Array.isArray(raw) && raw[0] === "Delegated") {
    const full = String(raw[1]);
    return {
      text: `account ${full}`,
      value: fullValue("signer", full, "delegated account"),
      ref: { kind: "delegated", address: full },
    };
  }
  if (Array.isArray(raw) && raw[0] === "External") {
    const verifier = String(raw[1]);
    const key = raw[2] instanceof Uint8Array ? raw[2] : new Uint8Array(0);
    const hex = toHex(key);
    const value = (label: string): DecodedValue => ({
      role: "signer",
      full: hex,
      short: `${hex.slice(0, 8)}...`,
      label,
    });
    const ref: SignerRef = { kind: "external", verifier, keyData: key };
    if (verifier === TESTNET_CONTRACTS.ed25519Verifier) {
      return { text: `Ed25519 key ${hex}`, value: value("Ed25519 key"), ref };
    }
    if (verifier === TESTNET_CONTRACTS.webauthnVerifier) {
      return { text: `passkey ${hex}`, value: value("passkey"), ref };
    }
    return {
      text: `key ${hex} held by verifier ${verifier}`,
      value: value(`key held by verifier ${verifier}`),
      ref,
    };
  }
  const text = Array.isArray(raw) ? "an unreadable signer" : String(raw);
  return { text, value: fullValue("signer", text, "unreadable") };
}

export function readSignerScVal(v: xdr.ScVal | undefined): SignerReading {
  if (!v) return { text: "(missing)", value: fullValue("signer", "(missing)") };
  try {
    return readSigner(scValToNative(v));
  } catch {
    const text = show(v);
    return { text, value: fullValue("signer", text, "unreadable") };
  }
}

export function readSignerRef(ref: SignerRef): SignerReading {
  return readSigner(
    ref.kind === "delegated" ? ["Delegated", ref.address] : ["External", ref.verifier, ref.keyData],
  );
}

export interface SignerConcern {
  readonly code: "unknown-verifier" | "contract-delegate";
  /** Why a signer like this needs a careful look. */
  readonly why: string;
}

/**
 * A signer whose approval is decided by code this product has not reviewed: a key held by a
 * verifier contract outside the registry (a verifier that always says yes makes the signer anyone),
 * or a contract used as a delegated signer (its own code decides whether an approval counts).
 */
export function signerConcern(s: SignerRef): SignerConcern | undefined {
  if (s.kind === "external" && knownVerifierWasm(s.verifier) === undefined) {
    return {
      code: "unknown-verifier",
      why: `its key is checked by the verifier contract ${s.verifier}, which is not one this product has reviewed. A verifier that always answers yes would make this signer anyone.`,
    };
  }
  if (s.kind === "delegated" && StrKey.isValidContract(s.address)) {
    return {
      code: "contract-delegate",
      why: `it is the contract ${s.address}, and that contract's own code decides whether an approval counts. A contract that always agrees would make this signer anyone.`,
    };
  }
  return undefined;
}

// ---------------------------------------------------------------- wording

/** The code hash a map of hashes holds for an address, comparing addresses as the chain does. */
export function codeHashOf(address: string, hashes: WasmHashes | undefined): string | undefined {
  if (!hashes) return undefined;
  const key = address.trim().toUpperCase();
  for (const [a, h] of Object.entries(hashes)) if (a.trim().toUpperCase() === key) return h;
  return undefined;
}

export const liveRule = (id: number | undefined, dctx: DecodeContext): RuleView | undefined =>
  id === undefined ? undefined : dctx.rules?.find((r) => r.id === id);

/** A ledger as a number and, when the current ledger is known, a wait. */
export function ledgerText(ledger: number, dctx: DecodeContext): string {
  if (dctx.ledger === undefined) return `ledger ${ledger}`;
  const left = (ledger - dctx.ledger) * (dctx.ledgerSeconds ?? 5);
  return left <= 0
    ? `ledger ${ledger} (already passed)`
    : `ledger ${ledger} (${approxTime(left)} from now)`;
}

/** A rule's last valid ledger: an Option, so void means it never expires. */
export function validUntilText(v: xdr.ScVal | undefined, dctx: DecodeContext): string {
  if (!v || v.type === "scvVoid") return "no expiry";
  try {
    return `valid until ${ledgerText(Number(scValToNative(v)), dctx)}`;
  } catch {
    return `valid until ${show(v)}`;
  }
}

/**
 * A payee as one line of text, with the whole receiving address. A muxed id is spelled out and said
 * to be only a label. The decode never shortens an address: a renderer that must may do so from the
 * structured values, and only where nothing is being confirmed.
 */
export function payeeText(to: string): string {
  try {
    const r = describeRecipient(to);
    const kind = r.kind === "contract" || r.kind === "muxed-contract" ? "contract " : "";
    return r.muxId === undefined
      ? `${kind}${r.base}`
      : `${kind}${r.base} (muxed id ${r.muxId}, the id only labels the payment)`;
  } catch {
    return to;
  }
}

/** An amount of a token: whole units for a token the product knows, else base units with the contract. */
export function amountText(token: string, amount: bigint | undefined, units: TokenUnits): string {
  if (amount === undefined) return "an unreadable amount";
  const unit = units[token];
  return unit ? formatUnits(amount, unit) : `${amount} base units of token ${token}`;
}

/** A limit amount: in the units of the rule's token when known, else in base units. */
export function tokenAmount(token: string | undefined, amount: bigint, units: TokenUnits): string {
  return token === undefined ? `${amount} base units` : amountText(token, amount, units);
}

export function tokenText(token: string, units: TokenUnits): { name: string; unit: UnitFormat } {
  const unit = units[token];
  return unit
    ? { name: unit.symbol ?? `token ${token}`, unit }
    : { name: `token ${token}`, unit: {} };
}

export const tokenValue = (token: string, units: TokenUnits): DecodedValue =>
  fullValue("token", token, units[token]?.symbol ?? "token");
