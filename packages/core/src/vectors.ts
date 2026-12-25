import { Address, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { authDigest, signaturePayload } from "./accounts/digest.js";
import { formatUnits } from "./accounts/headroom.js";
import {
  addressCredentials,
  assembleProposal,
  type SmartCall,
  summarizeContexts,
} from "./accounts/proposal.js";
import { fromHex, toHex } from "./bytes.js";
import { parseClassicProposal } from "./classic/proposal.js";
import { governanceOfChunk } from "./govern/lines.js";
import { TESTNET } from "./network.js";
import { ordersOfLines } from "./orders/changes.js";
import { decodedLinesOf } from "./proposals/decoded.js";
import { decodedPayments } from "./proposals/payments.js";
import { TESTNET_CONTRACTS } from "./testnet-contracts.js";

/**
 * The reference side of the published test vectors (contracts/digest-check/vectors.json). The
 * file lists inputs and the answers this library gives; every other implementation of the digest
 * and decode checks must give the same ones. This module turns an input into those answers, so the
 * file is generated from it and tested against it. It is not part of the browser bundle.
 */

/** A thing a transaction pays: the token (a contract, `native` or `CODE:ISSUER`), the payee, base units. */
export interface VectorPaid {
  readonly token: string;
  readonly payee: string;
  readonly amount: string;
}

export interface DigestInput {
  readonly account: string;
  readonly ruleIds: readonly number[];
  /** 32 bytes, hex. */
  readonly payload: string;
}

export interface SmartInput {
  readonly passphrase: string;
  readonly ruleIds: readonly number[];
  /** Unsigned account authorization entry, base64 XDR. */
  readonly accountEntry: string;
  /** Decimals the paid token reports; only the display of amounts depends on it. */
  readonly tokenDecimals?: number;
}

export interface ClassicInput {
  readonly passphrase: string;
  /** Unsigned transaction envelope, base64 XDR. */
  readonly envelope: string;
}

export type VectorKind = "digest" | "smart" | "classic";

export type VectorMemo =
  | { readonly type: "none" }
  | { readonly type: "text" | "id" | "hash" | "return"; readonly value: string };

/** What each request line asks; a request an implementation refuses is named in `refused`. */
export type VectorRequest = "digest" | "hashes" | "paid" | "orders" | "governance";

export interface VectorExpected {
  /** Requests that must be refused with an error; the fields that belong to them are absent. */
  readonly refused?: readonly VectorRequest[];
  /** digest: the digest a signer approves, hex. */
  readonly digest?: string;
  /** smart: the signature payload the network derives from the entry, hex. */
  readonly payload?: string;
  /** smart: the account the entry authorizes for. */
  readonly account?: string;
  /** smart: the expiry ledger the entry carries. */
  readonly expiryLedger?: number;
  /** smart: how many authorization contexts the call tree has. */
  readonly contexts?: number;
  /** smart: the standing order rule changes the entry holds, in the checker's line (`-` for none). */
  readonly orders?: string;
  /**
   * smart and classic: every call or operation that is not a payment, one item each, in the
   * checker's line (`-` for none; `notread|...` for one it does not read).
   */
  readonly governance?: string;
  /** classic: the transaction hash every signer signs, hex. */
  readonly txHash?: string;
  /** smart and classic: what is paid, in order; empty when nothing is. */
  readonly paid?: readonly VectorPaid[];
  /** smart with `tokenDecimals`: each amount of `paid` read with those decimals (core only). */
  readonly display?: readonly string[];
  /** classic: the memo (core only). */
  readonly memo?: VectorMemo;
  /** classic or smart payees that are muxed: the id of each payee of `paid`, or null (core only). */
  readonly muxedIds?: readonly (string | null)[];
}

export interface Vector {
  readonly id: string;
  readonly kind: VectorKind;
  /** Vectors that share a proposal name it; `chunk` is the position in it. */
  readonly proposal?: string;
  readonly chunk?: number;
  readonly tags: readonly string[];
  readonly input: DigestInput | SmartInput | ClassicInput;
  readonly expected: VectorExpected;
}

/** The id of a muxed address (M...), as a decimal string, or null for any other address. */
export function muxedIdOf(payee: string): string | null {
  if (!payee.startsWith("M")) return null;
  const raw = StrKey.decodeMed25519PublicKey(payee);
  return new DataView(raw.buffer, raw.byteOffset + 32, 8).getBigUint64(0).toString();
}

const refusal = (...what: VectorRequest[]): VectorExpected => ({ refused: what });

const decimalDisplay = (amount: string, decimals: number): string =>
  formatUnits(BigInt(amount), { decimals, symbol: "" });

function withDisplay(
  paid: readonly VectorPaid[],
  decimals: number | undefined,
): Pick<VectorExpected, "display"> {
  return decimals === undefined
    ? {}
    : {
        display: paid.map((p) =>
          /^-?\d+$/.test(p.amount) ? decimalDisplay(p.amount, decimals) : p.amount,
        ),
      };
}

const withMuxed = (paid: readonly VectorPaid[]): Pick<VectorExpected, "muxedIds"> =>
  paid.some((p) => p.payee.startsWith("M"))
    ? { muxedIds: paid.map((p) => muxedIdOf(p.payee)) }
    : {};

function digestAnswer(input: DigestInput): VectorExpected {
  try {
    return { digest: toHex(authDigest(input.account, input.ruleIds, fromHex(input.payload))) };
  } catch {
    return refusal("digest");
  }
}

function smartAnswer(input: SmartInput): VectorExpected {
  const entry = xdr.SorobanAuthorizationEntry.fromXDR(input.accountEntry, "base64");
  const creds = addressCredentials(entry);
  if (!creds) return refusal("hashes", "paid", "orders", "governance");
  const contexts = summarizeContexts(entry);
  const account = Address.fromScAddress(creds.address).toString();
  const root = contexts[0] as (typeof contexts)[number];
  const call: SmartCall = { contract: root.contract, function: root.function, args: root.args };
  // What is paid does not depend on the rule ids; any list of the right length reads the same.
  const proposal = assembleProposal({
    network: TESTNET,
    account,
    wasmHash: TESTNET_CONTRACTS.accountWasmHash,
    call,
    entry,
    ruleIds: contexts.map(() => 0),
  });
  const paid = decodedPayments(proposal).map((p) => ({
    token: p.token,
    payee: p.payee,
    amount: p.amount,
  }));
  const shared = {
    paid,
    orders: ordersOfLines(decodedLinesOf(proposal)),
    governance: governanceOfChunk(proposal),
    ...withDisplay(paid, input.tokenDecimals),
    ...withMuxed(paid),
  };
  if (contexts.length !== input.ruleIds.length) return { refused: ["hashes"], ...shared };
  const expiryLedger = creds.signatureExpirationLedger;
  const payload = signaturePayload(entry, expiryLedger, input.passphrase);
  return {
    payload: toHex(payload),
    digest: toHex(authDigest(account, input.ruleIds, payload)),
    account,
    expiryLedger,
    contexts: contexts.length,
    ...shared,
  };
}

function memoOf(m: { type: string; value?: unknown }): VectorMemo {
  if (m.type === "none") return { type: "none" };
  const v = m.value;
  const value =
    v instanceof Uint8Array
      ? m.type === "text"
        ? new TextDecoder().decode(v)
        : toHex(v)
      : String(v);
  return { type: m.type as "text" | "id" | "hash" | "return", value };
}

function classicAnswer(input: ClassicInput): VectorExpected {
  let tx: ReturnType<typeof TransactionBuilder.fromXDR>;
  try {
    tx = TransactionBuilder.fromXDR(input.envelope, input.passphrase);
  } catch {
    return refusal("hashes", "paid", "governance");
  }
  const txHash = toHex(tx.hash());
  if (!("operations" in tx) || "innerTransaction" in tx) {
    return { txHash, refused: ["paid", "governance"] };
  }
  const timeBounds = tx.timeBounds;
  const proposal = {
    version: 1 as const,
    account: tx.source,
    networkPassphrase: input.passphrase,
    txXdr: input.envelope,
    txHash,
    sequence: tx.sequence,
    minTime: Number(timeBounds?.minTime ?? 0),
    maxTime: Number(timeBounds?.maxTime ?? 0),
  };
  parseClassicProposal(proposal);
  const paid = decodedPayments(proposal).map((p) => ({
    token: p.token,
    payee: p.payee,
    amount: p.amount,
  }));
  return {
    txHash,
    paid,
    governance: governanceOfChunk(proposal),
    memo: memoOf(tx.memo),
    ...withMuxed(paid),
  };
}

/** The answers this library gives for an input: what every other implementation must give. */
export function referenceAnswer(
  kind: VectorKind,
  input: DigestInput | SmartInput | ClassicInput,
): VectorExpected {
  if (kind === "digest") return digestAnswer(input as DigestInput);
  if (kind === "smart") return smartAnswer(input as SmartInput);
  return classicAnswer(input as ClassicInput);
}

/** The request lines for a vector, in the checker's own protocol (see the file's description). */
export function vectorRequests(v: Pick<Vector, "kind" | "input">): {
  readonly request: VectorRequest;
  readonly line: string;
}[] {
  const hex = (s: string): string => toHex(new TextEncoder().encode(s));
  const ids = (xs: readonly number[]): string => (xs.length === 0 ? "-" : xs.join(","));
  if (v.kind === "digest") {
    const i = v.input as DigestInput;
    return [{ request: "digest", line: `digest ${i.account} ${ids(i.ruleIds)} ${i.payload}` }];
  }
  if (v.kind === "smart") {
    const i = v.input as SmartInput;
    return [
      {
        request: "hashes",
        line: `entry ${hex(i.passphrase)} ${ids(i.ruleIds)} ${i.accountEntry}`,
      },
      { request: "paid", line: `paid-entry ${i.accountEntry}` },
      { request: "orders", line: `orders-entry ${i.accountEntry}` },
      { request: "governance", line: `governance-entry ${i.accountEntry}` },
    ];
  }
  const i = v.input as ClassicInput;
  return [
    { request: "hashes", line: `classic ${hex(i.passphrase)} ${i.envelope}` },
    { request: "paid", line: `paid-classic ${i.envelope}` },
    { request: "governance", line: `governance-classic ${i.envelope}` },
  ];
}

/** `token|payee|amount` joined with `;`, or `-`: how the checker words a list of payments. */
export const paidLine = (paid: readonly VectorPaid[]): string =>
  paid.length === 0 ? "-" : paid.map((p) => `${p.token}|${p.payee}|${p.amount}`).join(";");

/**
 * What a checker's answers to `vectorRequests(v)` must be, as one string for each request (or
 * `error` for a refusal that may be worded in any way). Compare these, not the structured fields,
 * when asking a checker over its line protocol.
 */
export function expectedAnswers(v: Pick<Vector, "kind" | "expected">): string[] {
  const e = v.expected;
  const refused = (r: VectorRequest): boolean => e.refused?.includes(r) ?? false;
  const out: string[] = [];
  if (v.kind === "digest") {
    out.push(refused("digest") ? "error" : (e.digest as string));
  } else {
    if (refused("hashes")) out.push("error");
    else if (v.kind === "smart") {
      out.push(`${e.payload} ${e.digest} ${e.account} ${e.expiryLedger} ${e.contexts}`);
    } else out.push(e.txHash as string);
    out.push(refused("paid") ? "error" : paidLine(e.paid ?? []));
    if (v.kind === "smart") out.push(refused("orders") ? "error" : (e.orders ?? "-"));
    out.push(refused("governance") ? "error" : (e.governance ?? "-"));
  }
  return out;
}
