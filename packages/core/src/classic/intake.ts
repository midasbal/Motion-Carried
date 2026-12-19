import { Keypair, StrKey, Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { equalBytes, toHex } from "../bytes.js";
import type { ApprovalData, ApprovalSession, Proposal } from "../proposals/model.js";
import { describeClassic } from "./decode.js";
import {
  type ClassicProposal,
  MAX_CLASSIC_LIFETIME_SECONDS,
  parseClassicProposal,
} from "./proposal.js";
import type { ClassicAccountInfo } from "./threshold.js";

/**
 * Taking in what a wallet or another tool produced: signatures from a signed transaction, and an
 * unsigned transaction made elsewhere. Both read the transaction itself; nothing a person typed
 * beside it is believed.
 */
export class IntakeRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IntakeRefused";
  }
}

const parseEnvelope = (text: string, passphrase: string): Transaction => {
  let tx: ReturnType<typeof TransactionBuilder.fromXDR>;
  try {
    tx = TransactionBuilder.fromXDR(text.trim(), passphrase);
  } catch {
    throw new IntakeRefused(
      "That is not a transaction envelope (base64 XDR) for this network. Copy the signed XDR from the wallet or from Lab exactly.",
    );
  }
  if (!(tx instanceof Transaction)) {
    throw new IntakeRefused(
      "That is a fee-bump envelope: it wraps another transaction and pays its fee. Give the inner transaction instead, the one the treasury's signers signed.",
    );
  }
  return tx;
};

export interface IntakeResult {
  /** Signers whose signatures cover every open chunk, ready to post as approvals. */
  readonly sessions: readonly ApprovalSession[];
  /** Signers found on some chunks only. The pool takes one signer's approval of all chunks together. */
  readonly partial: readonly { signer: string; chunks: readonly number[]; of: number }[];
  /** One plain sentence per signature or file that was set aside, and per one taken. */
  readonly notes: readonly string[];
}

const hintOf = (key: string): Uint8Array => StrKey.decodeEd25519PublicKey(key).subarray(-4);

/**
 * Extract the signatures from wallet-signed transactions and match them to the treasury's signers.
 * Each signed transaction must be exactly one of the proposal's chunks (the same hash): a wallet
 * that changed the fee, sequence number, memo or an operation made a different transaction, and its
 * signatures are for that one, so the whole file is refused. A signature counts when its hint points
 * at a signer of the account and it verifies against the transaction hash; a signer who has already
 * approved is skipped.
 */
export function intakeSignedXdrs(
  p: Proposal,
  texts: readonly string[],
  account: ClassicAccountInfo,
): IntakeResult {
  if (p.kind !== "classic") {
    throw new IntakeRefused(
      "Signed transactions come from classic multisig accounts. A smart treasury's approvals are signatures over an authorization, made with carried approve or in the web app.",
    );
  }
  if (texts.length === 0) throw new IntakeRefused("Give at least one signed transaction.");
  const chunks = p.chunks.map((c) => c.signable as ClassicProposal);
  const passphrase = (chunks[0] as ClassicProposal).networkPassphrase;
  const already = new Set(p.approvals.map((a) => a.signer));
  const notes: string[] = [];
  const bySigner = new Map<string, Map<number, ApprovalData>>();
  texts.forEach((text, n) => {
    const tx = parseEnvelope(text, passphrase);
    const hash = toHex(tx.hash());
    const index = chunks.findIndex((c) => c.txHash === hash);
    if (index < 0) {
      const sameSlot = chunks.findIndex(
        (c) => c.account === tx.source && c.sequence === tx.sequence,
      );
      throw new IntakeRefused(
        `The transaction in item ${n + 1} (hash ${hash.slice(0, 16)}) is not a chunk of this proposal.${
          sameSlot >= 0
            ? ` It has the same account and sequence number as chunk ${sameSlot + 1} but different content (fee, memo, time bounds or an operation), so it is a different transaction and its signatures do not apply. Nothing was taken in.`
            : " Nothing was taken in."
        }`,
      );
    }
    let taken = 0;
    for (const sig of tx.signatures) {
      const hint = new Uint8Array(sig.hint.value);
      const raw = new Uint8Array(sig.signature.value);
      const candidates = account.signers.filter(
        (s) => s.type === "ed25519_public_key" && s.weight > 0 && equalBytes(hintOf(s.key), hint),
      );
      if (candidates.length === 0) {
        notes.push(
          `A signature with hint ${toHex(hint)} on chunk ${index + 1} matches no signer of the treasury, so it was ignored.`,
        );
        continue;
      }
      const who = candidates.find((s) => {
        try {
          return Keypair.fromPublicKey(s.key).verify(tx.hash(), raw as never);
        } catch {
          return false;
        }
      });
      if (!who) {
        notes.push(
          `A signature with hint ${toHex(hint)} on chunk ${index + 1} points at a signer of the treasury but does not verify against the transaction hash, so it was ignored.`,
        );
        continue;
      }
      if (already.has(who.key)) {
        notes.push(`${who.key.slice(0, 8)}... has already approved this proposal; skipped.`);
        continue;
      }
      const m = bySigner.get(who.key) ?? new Map<number, ApprovalData>();
      if (!m.has(index)) taken++;
      m.set(index, { scheme: "classic", signature: { publicKey: who.key, signature: toHex(raw) } });
      bySigner.set(who.key, m);
    }
    if (taken === 0 && tx.signatures.length === 0) {
      notes.push(`Item ${n + 1} (chunk ${index + 1}) carries no signatures: it is not signed yet.`);
    }
  });
  const open = p.chunks.map((c, i) => (c.state === "executed" ? -1 : i)).filter((i) => i >= 0);
  const sessions: ApprovalSession[] = [];
  const partial: { signer: string; chunks: number[]; of: number }[] = [];
  for (const [signer, m] of bySigner) {
    if (open.every((i) => m.has(i))) {
      sessions.push({
        signer,
        approvals: p.chunks.map((c, i) =>
          c.state === "executed" ? null : (m.get(i) as ApprovalData),
        ),
      });
      notes.push(
        `${signer.slice(0, 8)}... signed all ${open.length} chunk${open.length === 1 ? "" : "s"}.`,
      );
    } else {
      partial.push({
        signer,
        chunks: [...m.keys()].map((i) => i + 1).sort((a, b) => a - b),
        of: open.length,
      });
    }
  }
  return { sessions, partial, notes };
}

export interface AdoptResult {
  readonly chunk: ClassicProposal;
  /** Plain remarks to show with the decode (sequence gap, signatures not imported). */
  readonly notes: readonly string[];
}

/**
 * Take an unsigned classic transaction made elsewhere into a proposal. It is refused, with the
 * reason in plain words, when it is not the treasury's own transaction, needs other accounts'
 * signatures, has no expiry, an expired one or one more than 30 days away, a sequence number that
 * is already used, a precondition the product does not model (ledger bounds, minimum sequence, extra
 * signers) or an operation this product cannot decode.
 */
export function adoptClassicXdr(
  text: string,
  treasury: ClassicAccountInfo & { readonly sequence: string },
  networkPassphrase: string,
  now: number,
): AdoptResult {
  const tx = parseEnvelope(text, networkPassphrase);
  const notes: string[] = [];
  if (tx.source !== treasury.id) {
    throw new IntakeRefused(
      `The transaction's source is ${tx.source}, not the treasury ${treasury.id}. It would be authorized by that other account's signers, not by this treasury's, so it is not a treasury proposal.`,
    );
  }
  const other = tx.operations.findIndex((o) => o.source !== undefined && o.source !== treasury.id);
  if (other >= 0) {
    throw new IntakeRefused(
      `Operation ${other + 1} acts on behalf of ${tx.operations[other]?.source}, so it needs that account's signatures as well as the treasury's. A proposal here collects the treasury's signers only.`,
    );
  }
  const bounds = tx.timeBounds;
  if (!bounds || Number(bounds.maxTime) === 0) {
    throw new IntakeRefused(
      "The transaction has no expiry (no time bound, or a maximum time of 0), so once signed it could be submitted at any time in the future. Rebuild it with a maximum time and bring it again.",
    );
  }
  if (Number(bounds.maxTime) <= now) {
    throw new IntakeRefused(
      "The transaction's maximum time has already passed. Rebuild it with a later one.",
    );
  }
  if (Number(bounds.maxTime) > now + MAX_CLASSIC_LIFETIME_SECONDS) {
    throw new IntakeRefused(
      `The transaction stays valid for more than ${MAX_CLASSIC_LIFETIME_SECONDS / 86400} days. Anyone who holds the signed pieces could submit it until then, and the time bound cannot be shortened later. Rebuild it with a maximum time within ${MAX_CLASSIC_LIFETIME_SECONDS / 86400} days.`,
    );
  }
  const seq = BigInt(tx.sequence);
  const current = BigInt(treasury.sequence);
  if (seq <= current) {
    throw new IntakeRefused(
      `The transaction's sequence number ${tx.sequence} is not above the account's current ${treasury.sequence}: it has already been used or passed, and the network would refuse it. Rebuild it on ${current + 1n}.`,
    );
  }
  if (seq > current + 1n) {
    notes.push(
      `The transaction uses sequence number ${tx.sequence} but the account is at ${treasury.sequence}, so it can only run after ${seq - current - 1n} other transaction${seq - current - 1n === 1n ? "" : "s"} on the numbers in between.`,
    );
  }
  if (tx.signatures.length > 0) {
    notes.push(
      `The envelope carries ${tx.signatures.length} signature${tx.signatures.length === 1 ? "" : "s"}. They are not imported by adopting; give signed copies with --signed-xdr afterwards.`,
    );
  }
  const unsigned = xdr.TransactionEnvelope.fromXDR(tx.toXDR(), "base64");
  if (unsigned.type !== "envelopeTypeTx") throw new IntakeRefused("Unexpected envelope kind.");
  const bare = xdr.TransactionEnvelope.envelopeTypeTx(
    new xdr.TransactionV1Envelope({ tx: unsigned.v1.tx, signatures: [] }),
  );
  const chunk: ClassicProposal = {
    version: 1,
    account: treasury.id,
    networkPassphrase,
    txXdr: bare.toXDR("base64"),
    txHash: toHex(tx.hash()),
    sequence: tx.sequence,
    minTime: Number(bounds.minTime),
    maxTime: Number(bounds.maxTime),
  };
  // Re-reading it checks that the stated fields are the transaction's own.
  parseClassicProposal(chunk, networkPassphrase);
  const decoded = describeClassic(chunk);
  const unknown = decoded.warnings.filter((w) => w.code === "unrecognized-operation");
  if (unknown.length > 0) {
    throw new IntakeRefused(
      `This product cannot decode every operation in the transaction, so a signer could not see what they approve: ${unknown.map((w) => w.message).join(" ")}`,
    );
  }
  return { chunk, notes };
}
