import {
  Address,
  Keypair,
  StrKey,
  scValToNative,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import { approverName } from "../accounts/approver.js";
import { addressCredentials } from "../accounts/proposal.js";
import { equalBytes, fromHex, toHex } from "../bytes.js";
import type { NetworkConfig } from "../network.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import type { HorizonEffect } from "./effects.js";
import { toidOf } from "./effects.js";

/** One person or key that approved a transaction, as recovered from the transaction itself. */
export interface RecoveredApprover {
  /** A G address for a key, `passkey:<id>` for a passkey, or the delegate's address. */
  readonly signer: string;
  readonly kind: "key" | "passkey" | "delegate" | "delegate-key" | "unmatched";
  /** The weight the signer had when the transaction ran (classic only). */
  readonly weight?: number;
  readonly note?: string;
  /** How a person reads this approver where the identity alone cannot say it: a passkey's "passkey" and its check. */
  readonly label?: string;
}

export interface Provenance {
  readonly txHash: string;
  readonly kind: "classic" | "smart" | "unrecognized";
  readonly approvers: readonly RecoveredApprover[];
  /** Smart accounts: the context rules the signatures were made under. */
  readonly ruleIds?: readonly number[];
  /** What the reader should know, such as a hint that matched more than one signer. */
  readonly notes: readonly string[];
  /** Set when Horizon does not have the transaction at all: a record that names it cannot be right. */
  readonly absent?: true;
}

export interface AuthoritySigner {
  readonly key: string;
  readonly weight: number;
}

/** The effects of an account that change who may sign for it, kept so any past moment can be rebuilt. */
export interface AuthorityEvent {
  readonly id: string;
  readonly type: "created" | "updated" | "removed";
  readonly key: string;
  readonly weight: number;
}

/** Pick out the signer changes among an account's effects. */
export function authorityEventsOf(effects: readonly HorizonEffect[]): AuthorityEvent[] {
  const out: AuthorityEvent[] = [];
  for (const e of effects as readonly (HorizonEffect & {
    public_key?: string;
    weight?: number;
  })[]) {
    if (!e.public_key) continue;
    if (e.type === "signer_created")
      out.push({ id: e.paging_token, type: "created", key: e.public_key, weight: e.weight ?? 0 });
    else if (e.type === "signer_updated")
      out.push({ id: e.paging_token, type: "updated", key: e.public_key, weight: e.weight ?? 0 });
    else if (e.type === "signer_removed")
      out.push({ id: e.paging_token, type: "removed", key: e.public_key, weight: 0 });
  }
  return out;
}

/**
 * The signers an account had just before the transaction with this toid ran. The account's own key
 * counts with weight 1 until a change says otherwise (a new account starts that way).
 */
export function signersBefore(
  account: string,
  events: readonly AuthorityEvent[],
  txToid: bigint,
): AuthoritySigner[] {
  const weights = new Map<string, number>([[account, 1]]);
  for (const ev of [...events].sort((a, b) => (toidOf(a.id) < toidOf(b.id) ? -1 : 1))) {
    if (toidOf(ev.id) >= txToid) break;
    if (ev.type === "removed") weights.delete(ev.key);
    else weights.set(ev.key, ev.weight);
  }
  return [...weights].filter(([, w]) => w > 0).map(([key, weight]) => ({ key, weight }));
}

/**
 * Who signed a classic transaction, matched against the account's signers at the time. A hint is
 * only four bytes, so each signature is checked against the signers whose hints match: a hint that
 * fits more than one signer is resolved by verifying the signature and the note says so. A
 * signature no signer of that moment explains is reported, never dropped.
 */
export function classicProvenance(
  envelopeXdr: string,
  passphrase: string,
  txHash: string,
  signers: readonly AuthoritySigner[],
): Provenance {
  const notes: string[] = [];
  let built: ReturnType<typeof TransactionBuilder.fromXDR>;
  try {
    built = TransactionBuilder.fromXDR(envelopeXdr, passphrase);
  } catch {
    return {
      txHash,
      kind: "unrecognized",
      approvers: [],
      notes: ["The envelope could not be read."],
    };
  }
  const inner = "innerTransaction" in built ? built.innerTransaction : built;
  const hash = inner.hash();
  const approvers: RecoveredApprover[] = [];
  const counted = new Set<string>();
  for (const sig of inner.signatures) {
    const hint = new Uint8Array(sig.hint.value);
    const raw = new Uint8Array(sig.signature.value);
    const candidates = signers.filter((s) => {
      try {
        return equalBytes(StrKey.decodeEd25519PublicKey(s.key).subarray(-4), hint);
      } catch {
        return false;
      }
    });
    const matched = candidates.find((s) => {
      try {
        return Keypair.fromPublicKey(s.key).verify(hash, raw);
      } catch {
        return false;
      }
    });
    if (matched) {
      if (counted.has(matched.key)) continue;
      counted.add(matched.key);
      approvers.push({ signer: matched.key, kind: "key", weight: matched.weight });
      if (candidates.length > 1) {
        notes.push(
          `The hint ${toHex(hint)} fits ${candidates.length} signers of the account; the signature was checked against each and belongs to ${matched.key}.`,
        );
      }
    } else {
      approvers.push({
        signer: `hint:${toHex(hint)}`,
        kind: "unmatched",
        note:
          candidates.length > 0
            ? "The signature does not verify for any signer whose key ends the same way."
            : "No signer of the account at that time has a key that ends this way (a signer added later, a key that was removed, or a signature for another account in the transaction).",
      });
    }
  }
  return { txHash, kind: "classic", approvers, notes };
}

// ------------------------------------------------------------------ smart accounts

/** The variant of an XDR union, whichever way the library names it. */
const tagOf = (x: { readonly type: unknown }): string => {
  const t = x.type as string | { name: string };
  return typeof t === "string" ? t : t.name;
};

const mapEntries = (v: xdr.ScVal): { key: xdr.ScVal; val: xdr.ScVal }[] =>
  tagOf(v) === "scvMap" && Array.isArray(v.value)
    ? (v.value as { key: xdr.ScVal; val: xdr.ScVal }[])
    : [];
const vecItems = (v: xdr.ScVal): xdr.ScVal[] =>
  tagOf(v) === "scvVec" && Array.isArray(v.value) ? (v.value as xdr.ScVal[]) : [];
const symbolOf = (v: xdr.ScVal): string | undefined => {
  const n = scValToNative(v);
  return typeof n === "string" ? n : undefined;
};

export interface SmartVerifiers {
  /** Verifier contracts whose key data is a plain Ed25519 public key. */
  readonly ed25519: readonly string[];
  /** Verifier contracts that check passkey assertions; key data is the public key then the credential id. */
  readonly webauthn: readonly string[];
}

/** The verifier contracts the product knows: the testnet ones; on mainnet it has none, so smart signers are not recognised. */
export const smartVerifiersOf = (network: NetworkConfig): SmartVerifiers =>
  network.name === "testnet"
    ? {
        ed25519: [TESTNET_CONTRACTS.ed25519Verifier],
        webauthn: [TESTNET_CONTRACTS.webauthnVerifier],
      }
    : { ed25519: [], webauthn: [] };

function decodeSigner(
  signer: xdr.ScVal,
  verifiers: SmartVerifiers,
): { approver: RecoveredApprover; delegate?: string } | undefined {
  const items = vecItems(signer);
  const tag = items[0] ? symbolOf(items[0]) : undefined;
  if (tag === "Delegated" && items[1]) {
    const addr = String(scValToNative(items[1]));
    return { approver: { signer: addr, kind: "delegate" }, delegate: addr };
  }
  if (tag === "External" && items[1] && items[2]) {
    const verifier = String(scValToNative(items[1]));
    const data = new Uint8Array(scValToNative(items[2]) as Uint8Array);
    if (verifiers.ed25519.includes(verifier) && data.length === 32) {
      return { approver: { signer: StrKey.encodeEd25519PublicKey(data), kind: "key" } };
    }
    if (verifiers.webauthn.includes(verifier) && data.length > 65) {
      const credential = toHex(data.subarray(65));
      const named = approverName(`external:${verifier}:${toHex(data)}`);
      return {
        approver: {
          signer: `passkey:${credential.slice(0, 16)}`,
          kind: "passkey",
          note: `credential ${credential}`,
          ...(named.startsWith("passkey ") ? { label: named } : {}),
        },
      };
    }
    return {
      approver: {
        signer: `external:${verifier}:${toHex(data).slice(0, 16)}`,
        kind: "key",
        note: "A verifier this program does not know, so the key is shown as bytes.",
      },
    };
  }
  return undefined;
}

/**
 * The name `smartProvenance` and `classicProvenance` give the signer a proposal calls `signer`, so
 * an approval collected for a proposal can be looked for in the transaction that ran.
 */
export function provenanceIdOf(signer: string, verifiers: SmartVerifiers): string {
  const delegated = /^delegated:([GC][A-Z2-7]{55})$/.exec(signer)?.[1];
  if (delegated !== undefined) return delegated;
  const external = /^external:(C[A-Z2-7]{55}):((?:[0-9a-f]{2})+)$/.exec(signer);
  if (!external) return signer;
  const [, verifier, hex] = external as unknown as [string, string, string];
  const data = fromHex(hex);
  if (verifiers.ed25519.includes(verifier) && data.length === 32) {
    return StrKey.encodeEd25519PublicKey(data);
  }
  if (verifiers.webauthn.includes(verifier) && data.length > 65) {
    return `passkey:${toHex(data.subarray(65)).slice(0, 16)}`;
  }
  return `external:${verifier}:${hex.slice(0, 16)}`;
}

/** The keys that signed a delegate's own authorization entry (a G account, or a classic multisig account). */
function keysOfDelegateEntry(signature: xdr.ScVal): string[] {
  const keys: string[] = [];
  for (const item of vecItems(signature)) {
    for (const { key, val } of mapEntries(item)) {
      if (symbolOf(key) === "public_key") {
        const raw = scValToNative(val) as Uint8Array;
        if (raw.length === 32) keys.push(StrKey.encodeEd25519PublicKey(new Uint8Array(raw)));
      }
    }
  }
  return keys;
}

/**
 * Who approved a smart-account transaction, from the signer map in the account's authorization
 * entry: every external signer (an Ed25519 key or a passkey) and every delegate, and for each
 * delegate the keys that signed its own entry. The chain already accepted these signatures; this
 * reads them back, it does not judge them.
 */
export function smartProvenance(
  envelopeXdr: string,
  passphrase: string,
  txHash: string,
  treasury: string,
  verifiers: SmartVerifiers,
): Provenance {
  let built: ReturnType<typeof TransactionBuilder.fromXDR>;
  try {
    built = TransactionBuilder.fromXDR(envelopeXdr, passphrase);
  } catch {
    return {
      txHash,
      kind: "unrecognized",
      approvers: [],
      notes: ["The envelope could not be read."],
    };
  }
  const tx = "innerTransaction" in built ? built.innerTransaction : built;
  const entries: xdr.SorobanAuthorizationEntry[] = [];
  for (const op of tx.operations) {
    if (op.type === "invokeHostFunction") entries.push(...(op.auth ?? []));
  }
  const addressOf = (e: xdr.SorobanAuthorizationEntry): string | undefined => {
    const c = addressCredentials(e);
    return c ? Address.fromScAddress(c.address).toString() : undefined;
  };
  const sigOf = (e: xdr.SorobanAuthorizationEntry): xdr.ScVal =>
    (addressCredentials(e) as NonNullable<ReturnType<typeof addressCredentials>>).signature;
  const account = entries.find((e) => addressOf(e) === treasury);
  if (!account) {
    return {
      txHash,
      kind: "unrecognized",
      approvers: [],
      notes: ["No authorization entry of this treasury is in the transaction."],
    };
  }
  const payload = sigOf(account);
  const approvers: RecoveredApprover[] = [];
  const notes: string[] = [];
  let ruleIds: number[] | undefined;
  for (const { key, val } of mapEntries(payload)) {
    const name = symbolOf(key);
    if (name === "context_rule_ids") ruleIds = vecItems(val).map((x) => Number(scValToNative(x)));
    if (name !== "signers") continue;
    for (const entry of mapEntries(val)) {
      const s = decodeSigner(entry.key, verifiers);
      if (!s) continue;
      approvers.push(s.approver);
      if (s.delegate) {
        const nested = entries.find((e) => addressOf(e) === s.delegate);
        if (!nested) {
          notes.push(
            `The delegate ${s.delegate} has no authorization entry of its own in the transaction.`,
          );
          continue;
        }
        for (const k of keysOfDelegateEntry(sigOf(nested))) {
          approvers.push({
            signer: k,
            kind: "delegate-key",
            note: `signed for the delegate ${s.delegate}`,
          });
        }
      }
    }
  }
  return {
    txHash,
    kind: "smart",
    approvers,
    ...(ruleIds ? { ruleIds } : {}),
    notes,
  };
}
