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

/** Protocol limit on operations in one classic transaction. */
export const MAX_CLASSIC_OPERATIONS = 100;
/** Default lifetime of a classic proposal: 7 days. */
export const DEFAULT_CLASSIC_LIFETIME_SECONDS = 7 * 24 * 3600;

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
    txHash: Buffer.from(tx.hash()).toString("hex"),
    sequence: tx.sequence,
    minTime,
    maxTime,
  };
}

export function parseClassicProposal(p: ClassicProposal): Transaction {
  const tx = TransactionBuilder.fromXDR(p.txXdr, p.networkPassphrase);
  if (!(tx instanceof Transaction)) throw new Error("A fee-bump envelope cannot be a proposal");
  if (Buffer.from(tx.hash()).toString("hex") !== p.txHash) {
    throw new Error("The transaction hash does not match the stored transaction");
  }
  if (tx.source !== p.account)
    throw new Error("The transaction source is not the proposal account");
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
  const tx = parseClassicProposal(p);
  return {
    publicKey: keypair.publicKey(),
    signature: Buffer.from(keypair.sign(Buffer.from(tx.hash()))).toString("hex"),
  };
}

export function verifyClassicSignature(p: ClassicProposal, s: ClassicSignature): boolean {
  const tx = parseClassicProposal(p);
  try {
    return Keypair.fromPublicKey(s.publicKey).verify(
      Buffer.from(tx.hash()),
      Buffer.from(s.signature, "hex"),
    );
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
    tx.addSignature(s.publicKey, Buffer.from(s.signature, "hex").toString("base64"));
    added.add(s.publicKey);
  }
  return tx;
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
