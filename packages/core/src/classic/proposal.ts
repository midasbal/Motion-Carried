import {
  Account,
  type FeeBumpTransaction,
  Keypair,
  type Memo,
  type Operation,
  StrKey,
  Transaction,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import { fromHex, toBase64, toHex } from "../bytes.js";
import { assertSigningPassphrase } from "../network.js";
import { MAX_BASE_FEE } from "./fee.js";

/** Protocol limit on operations in one classic transaction. */
export const MAX_CLASSIC_OPERATIONS = 100;
/**
 * The longest a classic proposal may stay valid, 30 days. Anyone who holds the signed pieces can
 * submit them until the time bound, and it cannot be shortened afterwards, so a longer one is refused
 * wherever a proposal is made, taken in or checked (`verifyProposal` counts from its creation time).
 */
export const MAX_CLASSIC_LIFETIME_SECONDS = 30 * 24 * 3600;
/**
 * Default lifetime of a classic proposal: 72 hours. Anyone who holds the signed pieces can submit them
 * until this time, and the time bound cannot be shortened afterwards, so it is kept short by default.
 */
export const DEFAULT_CLASSIC_LIFETIME_SECONDS = 72 * 3600;

export interface ClassicProposalParams {
  /** The multisig account (G address). It is the source of the transaction. */
  readonly account: string;
  /** Current sequence number of that account, as a decimal string. The transaction uses the next one. */
  readonly accountSequence: string;
  readonly operations: readonly xdr.Operation[];
  readonly networkPassphrase: string;
  /** Unix seconds before which the transaction is invalid. Defaults to 0 (valid at once), so clock skew cannot make it too early. */
  readonly minTime?: number;
  /** Unix seconds after which the transaction is invalid. Defaults to 72 hours from now. */
  readonly maxTime?: number;
  /** Per operation fee in stroops. */
  readonly baseFee?: string;
  readonly memo?: Memo;
}

export interface ClassicProposal {
  readonly version: 1;
  readonly account: string;
  readonly networkPassphrase: string;
  /** Unsigned transaction envelope, base64 XDR. */
  readonly txXdr: string;
  /** Hex of the transaction hash every signer signs. */
  readonly txHash: string;
  /** Sequence number the transaction consumes. Proposals sharing one are mutually exclusive. */
  readonly sequence: string;
  readonly minTime: number;
  readonly maxTime: number;
}

/** Build an unsigned classic proposal with explicit time bounds. */
export function buildClassicProposal(p: ClassicProposalParams): ClassicProposal {
  if (p.operations.length === 0) throw new Error("A proposal needs at least one operation");
  if (p.operations.length > MAX_CLASSIC_OPERATIONS) {
    throw new Error(`A classic transaction holds at most ${MAX_CLASSIC_OPERATIONS} operations`);
  }
  if (!StrKey.isValidEd25519PublicKey(p.account))
    throw new Error("The account must be a G address");
  const minTime = p.minTime ?? 0;
  const maxTime = p.maxTime ?? Math.floor(Date.now() / 1000) + DEFAULT_CLASSIC_LIFETIME_SECONDS;
  if (maxTime <= minTime) throw new Error("The expiry must be after the start time");
  const builder = new TransactionBuilder(new Account(p.account, p.accountSequence), {
    fee: p.baseFee ?? "100",
    networkPassphrase: p.networkPassphrase,
    timebounds: { minTime, maxTime },
  });
  if (p.memo) builder.addMemo(p.memo);
  for (const op of p.operations) builder.addOperation(op);
  const tx = builder.build();
  const foreign = foreignSourceReason(tx, p.account);
  if (foreign) throw new Error(foreign);
  return {
    version: 1,
    account: p.account,
    networkPassphrase: p.networkPassphrase,
    txXdr: tx.toXDR(),
    txHash: toHex(tx.hash()),
    sequence: tx.sequence,
    minTime,
    maxTime,
  };
}

/**
 * The reason a transaction is refused when one of its operations is for another account, or nothing.
 * A signature over the transaction hash is also valid for any other account whose own key made it, so
 * an operation that acts for that account would let one cosigner's approval of the treasury's
 * proposal also authorize a payment out of the cosigner's personal account.
 */
export function foreignSourceReason(tx: Transaction, account: string): string | undefined {
  const index = tx.operations.findIndex((o) => o.source !== undefined && o.source !== account);
  if (index < 0) return undefined;
  const op = tx.operations[index];
  return `Operation ${index + 1} (${op?.type}) is made on behalf of ${op?.source}, not the treasury ${account}; a proposal may hold the treasury's own operations only, because a signature on it would also authorize that operation for anyone who signs for the other account.`;
}

/** The old envelope format has no place in a proposal: the checks and the decode read the current one only. */
export const OLD_ENVELOPE_REASON =
  "This transaction is in the old V0 envelope format, which this product does not read. Rebuild it as a current transaction.";

/**
 * Preconditions beyond the time bounds change when or by whom a transaction can run, which the
 * product's checks (sequence order, expiry, signatures) do not model, so a transaction that uses
 * one is refused rather than shown as if it were plain:
 * - ledger bounds end or start the transaction by ledger, not by the time shown as its expiry;
 * - a minimum sequence number, age or ledger gap lets it run out of the usual order;
 * - an extra signer needs a signature no approval can supply, so it could never run.
 */
function refusePreconditions(tx: Transaction): void {
  const lb = tx.ledgerBounds;
  if (lb && (Number(lb.minLedger) > 0 || Number(lb.maxLedger) > 0)) {
    throw new Error(
      "This transaction has ledger bounds. Its expiry here is a time, so a transaction that is limited by ledger is refused: rebuild it with time bounds only.",
    );
  }
  if (
    tx.minAccountSequence !== undefined ||
    Number(tx.minAccountSequenceAge ?? 0) > 0 ||
    Number(tx.minAccountSequenceLedgerGap ?? 0) > 0
  ) {
    throw new Error(
      "This transaction has a minimum-sequence precondition, which lets it run out of the usual sequence order. It is refused: rebuild it without one.",
    );
  }
  if ((tx.extraSigners?.length ?? 0) > 0) {
    throw new Error(
      "This transaction needs an extra signer that the treasury's approvals cannot supply, so it could never run. It is refused.",
    );
  }
}

/**
 * Read a classic proposal and check that every stated field is what the transaction says: hash,
 * source, sequence number and both time bounds. The state of a proposal is decided from these
 * fields, so a field that disagrees with the signed transaction is refused. Pass the network
 * the proposal is meant for to also refuse a transaction built for another one.
 */
export function parseClassicProposal(p: ClassicProposal, expectedPassphrase?: string): Transaction {
  if (expectedPassphrase !== undefined && p.networkPassphrase !== expectedPassphrase) {
    throw new Error("This transaction is for another network than the proposal");
  }
  const tx = TransactionBuilder.fromXDR(p.txXdr, p.networkPassphrase);
  if (!(tx instanceof Transaction)) throw new Error("A fee-bump envelope cannot be a proposal");
  if (tx.toEnvelope().type !== "envelopeTypeTx") throw new Error(OLD_ENVELOPE_REASON);
  if (toHex(tx.hash()) !== p.txHash) {
    throw new Error("The transaction hash does not match the stored transaction");
  }
  if (tx.source !== p.account)
    throw new Error("The transaction source is not the proposal account");
  if (tx.sequence !== p.sequence) {
    throw new Error("The stated sequence number is not the one in the transaction");
  }
  // The proposal is the unsigned transaction: signatures are added from the approvals at execution.
  // A signature already inside it would be counted twice or make the network refuse the extra one,
  // so a creator could post a proposal that shows ready and can never run.
  if (tx.signatures.length > 0) {
    throw new Error(
      "This transaction already carries signatures. A proposal holds the unsigned transaction; the signers' approvals are added to it later.",
    );
  }
  refusePreconditions(tx);
  // A creator on another client could post any fee: the executor's fee-bump must offer at least the
  // fee the signed transaction carries, so an absurd one makes the proposal unaffordable to run.
  const perOperation = Number(tx.fee) / Math.max(1, tx.operations.length);
  if (perOperation > MAX_BASE_FEE) {
    throw new Error(
      `This transaction offers ${perOperation} stroops per operation, more than the ${MAX_BASE_FEE} a proposal may carry. It is refused: rebuild it with a lower fee.`,
    );
  }
  const foreign = foreignSourceReason(tx, p.account);
  if (foreign) throw new Error(foreign);
  const bounds = tx.timeBounds;
  if (!bounds) throw new Error("The transaction has no time bounds");
  if (Number(bounds.minTime) !== p.minTime) {
    throw new Error("The stated start time is not the one in the transaction");
  }
  if (Number(bounds.maxTime) !== p.maxTime) {
    throw new Error("The stated expiry time is not the one in the transaction");
  }
  return tx;
}

export interface ClassicSignature {
  /** G address of the signing key. */
  readonly publicKey: string;
  /** Hex of the 64 byte signature over the transaction hash. */
  readonly signature: string;
}

/** Sign the transaction hash of a proposal, after checking the hash is the transaction's own. */
export function signClassic(p: ClassicProposal, keypair: Keypair): ClassicSignature {
  // Decided by the proposal's own network passphrase, at the call itself, like every signing function.
  assertSigningPassphrase(p.networkPassphrase);
  const tx = parseClassicProposal(p);
  return {
    publicKey: keypair.publicKey(),
    signature: toHex(keypair.sign(tx.hash())),
  };
}

export function verifyClassicSignature(p: ClassicProposal, s: ClassicSignature): boolean {
  const tx = parseClassicProposal(p);
  try {
    return Keypair.fromPublicKey(s.publicKey).verify(tx.hash(), fromHex(s.signature));
  } catch {
    return false;
  }
}

/**
 * Merge independent signatures into one signed envelope. Every signature is
 * verified against the transaction hash first; duplicates collapse to one.
 */
export function mergeClassicSignatures(
  p: ClassicProposal,
  signatures: readonly ClassicSignature[],
): Transaction {
  const tx = parseClassicProposal(p);
  const added = new Set<string>();
  for (const s of signatures) {
    if (added.has(s.publicKey)) continue;
    if (!verifyClassicSignature(p, s))
      throw new Error(`The signature of ${s.publicKey} does not verify`);
    tx.addSignature(s.publicKey, toBase64(fromHex(s.signature)));
    added.add(s.publicKey);
  }
  return tx;
}

/**
 * The fewest signatures that reach the weight a transaction needs, heaviest first. The network refuses a
 * transaction that carries a signature it did not need (seen: tx_bad_auth_extra), so when more signers
 * approved than the threshold asks for, only enough of them go on the envelope. Taking the heaviest first
 * leaves no signature that could be dropped while the threshold still holds.
 */
export function sufficientSignatures(
  signatures: readonly ClassicSignature[],
  weightOf: (publicKey: string) => number,
  required: number,
): ClassicSignature[] {
  const ranked = [...signatures].sort((a, b) => weightOf(b.publicKey) - weightOf(a.publicKey));
  const chosen: ClassicSignature[] = [];
  let total = 0;
  for (const s of ranked) {
    if (total >= required && total > 0) break;
    const w = weightOf(s.publicKey);
    if (w <= 0) continue;
    chosen.push(s);
    total += w;
  }
  return chosen;
}

/** The unsigned wrapper of a signed transaction, so the account named as `feeSource` can pay its fee. */
export function buildFeeBump(
  inner: Transaction,
  feeSource: string,
  baseFee: string,
  networkPassphrase: string,
): FeeBumpTransaction {
  return TransactionBuilder.buildFeeBumpTransaction(feeSource, baseFee, inner, networkPassphrase);
}

/** Wrap a signed transaction so another account pays the fee. The payer signs only the wrapper. */
export function feeBump(
  inner: Transaction,
  payer: Keypair,
  baseFee: string,
  networkPassphrase: string,
): FeeBumpTransaction {
  assertSigningPassphrase(networkPassphrase);
  const bump = buildFeeBump(inner, payer.publicKey(), baseFee, networkPassphrase);
  bump.sign(payer);
  return bump;
}

export type { Operation };
