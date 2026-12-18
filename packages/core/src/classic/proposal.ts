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

/** Protocol limit on operations in one classic transaction. */
export const MAX_CLASSIC_OPERATIONS = 100;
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
  /** Unix seconds after which the transaction is invalid. Defaults to seven days from now. */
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
  if (toHex(tx.hash()) !== p.txHash) {
    throw new Error("The transaction hash does not match the stored transaction");
  }
  if (tx.source !== p.account)
    throw new Error("The transaction source is not the proposal account");
  if (tx.sequence !== p.sequence) {
    throw new Error("The stated sequence number is not the one in the transaction");
  }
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

/** Wrap a signed transaction so another account pays the fee. The payer signs only the wrapper. */
export function feeBump(
  inner: Transaction,
  payer: Keypair,
  baseFee: string,
  networkPassphrase: string,
): FeeBumpTransaction {
  const bump = TransactionBuilder.buildFeeBumpTransaction(payer, baseFee, inner, networkPassphrase);
  bump.sign(payer);
  return bump;
}

export type { Operation };
