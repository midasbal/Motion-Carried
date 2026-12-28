import {
  Account,
  type FeeBumpTransaction,
  Operation,
  rpc,
  SorobanDataBuilder,
  Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { toHex } from "./bytes.js";
import { assertSigningPassphrase } from "./network.js";
import { type SendPacing, sendRetrying } from "./send.js";
import { signWith, type TxSigner } from "./signer.js";

/**
 * The one place a Soroban transaction is built to its final fee, signed and sent. A plain
 * transaction carries its whole fee (the inclusion bid plus the declared resource fee) in a 32 bit
 * field, at most 4,294,967,295 stroops (429.4967295 XLM). When the total does not fit, the inner
 * transaction carries the declared resource fee in its Soroban data alone and is wrapped in a
 * fee-bump, paid and signed by the same account, whose fee is a 64 bit number. When it fits, what is
 * sent is exactly what a plain build gives.
 */
export const MAX_PLAIN_FEE = 4_294_967_295n;

/** The name of the switch that wraps every transaction even when its fee fits: for tests and the live proof, in no help text. */
export const FORCE_WRAP_SWITCH = "MOTION_CARRIED_FORCE_WRAP";

/** True when the switch is set in this process (never in a browser). */
export function wrapForced(): boolean {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env;
  return env?.[FORCE_WRAP_SWITCH] === "1";
}

/**
 * The most resource fee, in stroops (5,000 XLM), this product will declare in a transaction it
 * signs, whatever the simulation asks for. The fee is the node's estimate; an estimate of this size
 * is a node that is wrong or lying, and a treasury's key must not pay it.
 */
export const MAX_RESOURCE_FEE = 50_000_000_000n;

/** Whether a total of one inclusion bid and a declared resource fee fits a plain transaction's fee field. */
export const fitsPlainFee = (inclusionFee: bigint, resourceFee: bigint): boolean =>
  inclusionFee + resourceFee <= MAX_PLAIN_FEE;

const resourceFeeOf = (data: xdr.SorobanTransactionData): bigint => BigInt(data.resourceFee);

/** The declared resource fee in a transaction's Soroban data, or 0 when it has none. */
export function declaredResourceOf(tx: Transaction): bigint {
  const envelope = tx.toEnvelope();
  if (envelope.type !== "envelopeTypeTx") return 0n;
  const ext = envelope.value.tx.ext;
  return ext.type === "sorobanData" ? resourceFeeOf(ext.value) : 0n;
}

/**
 * True for a transaction built by `buildSorobanTransaction` whose fee did not fit: its own fee field
 * holds the inclusion bid alone, below the resource fee it declares, and only a fee-bump can carry it.
 */
export const isOversize = (tx: Transaction): boolean => BigInt(tx.fee) < declaredResourceOf(tx);

/** What a Soroban transaction needs to be built: its one operation, its Soroban data and the bid. */
export interface SorobanBuild {
  readonly account: Account;
  readonly passphrase: string;
  readonly operation: xdr.Operation;
  /** The footprint and resources, with the resource fee to declare already set. */
  readonly data: xdr.SorobanTransactionData;
  /** The inclusion bid, stroops per operation. */
  readonly inclusionFee: bigint;
  readonly timeoutSeconds: number;
}

/**
 * Build the transaction. When the total fits, the SDK's own builder gives the plain transaction.
 * When it does not, the SDK refuses, so the envelope is built with no resource fee and the declared
 * fee is then set in its Soroban data, leaving the fee field at the inclusion bid.
 */
export function buildSorobanTransaction(b: SorobanBuild): Transaction {
  const resource = resourceFeeOf(b.data);
  if (resource > MAX_RESOURCE_FEE) {
    throw new Error(
      `The network's simulation asks for a resource fee of ${resource / 10_000_000n} XLM, above the ${MAX_RESOURCE_FEE / 10_000_000n} XLM this app will ever declare, so nothing was signed or sent. The node's estimate is probably wrong: try again, or use another RPC.`,
    );
  }
  const builder = (data: xdr.SorobanTransactionData): TransactionBuilder =>
    new TransactionBuilder(b.account, {
      fee: b.inclusionFee.toString(),
      networkPassphrase: b.passphrase,
    })
      .addOperation(b.operation)
      .setSorobanData(data)
      .setTimeout(b.timeoutSeconds);
  if (fitsPlainFee(b.inclusionFee, resource)) return builder(b.data).build();
  const bare = builder(new SorobanDataBuilder(b.data).setResourceFee(0n).build()).build();
  const envelope = bare.toEnvelope();
  if (envelope.type !== "envelopeTypeTx")
    throw new Error("A Soroban transaction is a version 1 envelope");
  const old = envelope.value.tx;
  const patched = new xdr.Transaction({
    sourceAccount: old.sourceAccount,
    fee: old.fee,
    seqNum: old.seqNum,
    cond: old.cond,
    memo: old.memo,
    operations: old.operations,
    ext: xdr.TransactionExt.sorobanData(new SorobanDataBuilder(b.data).build()),
  });
  return new Transaction(
    xdr.TransactionEnvelope.envelopeTypeTx(
      new xdr.TransactionV1Envelope({ tx: patched, signatures: [] }),
    ),
    b.passphrase,
  );
}

/**
 * Simulate a transaction and put the result in it, as the SDK's `prepareTransaction` does, with the
 * fee the simulation asked for declared as the resource fee. The same transaction results when the
 * total fits; when it does not, the declared fee goes on the envelope as `buildSorobanTransaction` does.
 */
export async function prepareSorobanTransaction(
  server: Pick<rpc.Server, "simulateTransaction" | "prepareTransaction">,
  built: Transaction,
): Promise<Transaction> {
  try {
    return await server.prepareTransaction(built);
  } catch (e) {
    // Only the builder's refusal of a fee that does not fit is taken over here; any other error is the caller's.
    if (!/exceeds the maximum uint32/.test(e instanceof Error ? e.message : String(e))) throw e;
  }
  const sim = await server.simulateTransaction(built);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  const inclusion = BigInt(built.fee);
  const op = built.operations[0];
  const envelope = built.toEnvelope();
  const first = envelope.type === "envelopeTypeTx" ? envelope.value.tx.operations[0] : undefined;
  if (op === undefined || first === undefined) {
    throw new Error("A Soroban transaction needs its one operation");
  }
  const operation =
    op.type === "invokeHostFunction"
      ? Operation.invokeHostFunction({
          source: op.source,
          func: op.func,
          auth: (op.auth ?? []).length > 0 ? (op.auth ?? []) : (sim.result?.auth ?? []),
        })
      : first;
  return buildSorobanTransaction({
    account: sourceOf(built),
    passphrase: built.networkPassphrase,
    operation,
    data: sim.transactionData.build(),
    inclusionFee: inclusion,
    timeoutSeconds: timeoutSecondsOf(built),
  });
}

/** An account for the transaction's source at the sequence number it was built from (the builder adds one). */
function sourceOf(tx: Transaction): Account {
  return new Account(tx.source, (BigInt(tx.sequence) - 1n).toString());
}

function timeoutSecondsOf(tx: Transaction): number {
  const max = tx.timeBounds?.maxTime;
  if (max === undefined || max === "0") return 120;
  return Math.max(30, Number(max) - Math.floor(Date.now() / 1000));
}

export interface SorobanSendOptions {
  readonly pacing?: SendPacing;
  /** Wrap in a fee-bump even when the fee fits (tests and the live proof; defaults to the switch). */
  readonly forceWrap?: boolean;
  /** Called with the hash after signing and before sending, so it can be recorded first. */
  readonly beforeSend?: (hash: string) => void | Promise<void>;
}

/** What went out: the network's answer, the hash that landed (the fee-bump's when wrapped) and whether it was wrapped. */
export interface SorobanSent {
  readonly sent: rpc.Api.SendTransactionResponse;
  readonly hash: string;
  readonly wrapped: boolean;
  /** Set when the node answered under a hash other than the one this program computed. It is not followed. */
  readonly answeredWith?: string;
}

/**
 * Sign a Soroban transaction as its source and wrap it in a fee-bump when it must be (its fee did
 * not fit) or when wrapping is forced. The fee-bump is paid and signed by the same account.
 */
export async function signSoroban(
  payer: TxSigner,
  tx: Transaction,
  passphrase: string,
  forceWrap: boolean = wrapForced(),
): Promise<{ readonly signed: Transaction | FeeBumpTransaction; readonly wrapped: boolean }> {
  assertSigningPassphrase(passphrase);
  if (payer.publicKey !== tx.source) {
    throw new Error("The key that pays is not the account this transaction was prepared for");
  }
  const inner = await signWith(payer, tx, passphrase);
  if (!forceWrap && !isOversize(tx)) return { signed: inner, wrapped: false };
  const inclusion = isOversize(tx) ? BigInt(tx.fee) : BigInt(tx.fee) - declaredResourceOf(tx);
  const bump = TransactionBuilder.buildFeeBumpTransaction(
    payer.publicKey,
    inclusion.toString(),
    inner,
    passphrase,
  );
  return { signed: await signWith(payer, bump, passphrase), wrapped: true };
}

/** Sign (and wrap when it must be) and send one Soroban transaction. Only "try again later" is retried, with the same signed bytes. */
export async function sendSoroban(
  server: Pick<rpc.Server, "sendTransaction">,
  payer: TxSigner,
  tx: Transaction,
  passphrase: string,
  opts: SorobanSendOptions = {},
): Promise<SorobanSent> {
  const { signed, wrapped } = await signSoroban(payer, tx, passphrase, opts.forceWrap);
  return sendSigned(server, signed, wrapped, opts);
}

/** Send a Soroban transaction somebody else signed as it is (a wallet's answer); it cannot be wrapped here. */
export async function sendSignedSoroban(
  server: Pick<rpc.Server, "sendTransaction">,
  signed: Transaction,
  opts: SorobanSendOptions = {},
): Promise<SorobanSent> {
  return sendSigned(server, signed, false, opts);
}

async function sendSigned(
  server: Pick<rpc.Server, "sendTransaction">,
  signed: Transaction | FeeBumpTransaction,
  wrapped: boolean,
  opts: SorobanSendOptions,
): Promise<SorobanSent> {
  assertSigningPassphrase(signed.networkPassphrase);
  const hash = toHex(signed.hash());
  await opts.beforeSend?.(hash);
  const sent = await sendRetrying(server, signed, opts.pacing);
  // What is waited for is the transaction this program signed, never one the node names. An answer
  // under another hash is not trusted and not an error: the transaction was sent, so the caller looks
  // up the hash it computed, and `answeredWith` says what the node named.
  const answeredWith =
    typeof sent.hash === "string" && sent.hash.toLowerCase() !== hash ? sent.hash : undefined;
  if (answeredWith !== undefined) return { sent, hash, wrapped, answeredWith };
  return { sent, hash, wrapped };
}
