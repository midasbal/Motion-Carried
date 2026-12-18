import {
  Address,
  type Horizon,
  type rpc,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import { consumedNonces } from "../accounts/nonce.js";
import { addressCredentials, parseAccountEntry } from "../accounts/proposal.js";
import { fromUtf8, toBase64 } from "../bytes.js";
import type { NetworkConfig } from "../network.js";
import { type ChunkRecord, isClassicChunk, isSmartChunk } from "../proposals/model.js";

/** What the chain says about a transaction a client claims executed a chunk. */
export type ChunkConfirmation =
  | { readonly state: "executed"; readonly ledger: number }
  | { readonly state: "failed"; readonly reason: string }
  /** Not on the chain (yet). `oldestLedgerCloseTime` (unix seconds) is the start of what the RPC still remembers. */
  | { readonly state: "pending"; readonly oldestLedgerCloseTime?: number }
  | { readonly state: "mismatch"; readonly reason: string };

const sameXdr = (a: { toXDR(): Uint8Array }, b: { toXDR(): Uint8Array }): boolean => {
  const x = a.toXDR();
  const y = b.toXDR();
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

/**
 * Read a transaction from the chain and decide whether it is the execution of this chunk.
 * Smart: it invokes exactly the chunk's call, carries the chunk's own authorization entry, and, to
 * count as executed, was successful and created the entry's nonce (the host's record of using it).
 * Classic: the transaction is the chunk's transaction, or a fee bump around it. Nothing the
 * caller says about the transaction is trusted; everything here is read from the chain.
 */
export async function confirmChunk(
  chain: { readonly rpc?: rpc.Server; readonly horizon?: Horizon.Server },
  network: NetworkConfig,
  chunk: ChunkRecord,
  txHash: string,
): Promise<ChunkConfirmation> {
  const signable = chunk.signable;
  if (isSmartChunk(signable)) {
    if (!chain.rpc) throw new Error("A Soroban RPC connection is needed to confirm a smart chunk");
    const res = await chain.rpc.getTransaction(txHash);
    if (res.status === "NOT_FOUND") {
      return { state: "pending", oldestLedgerCloseTime: res.oldestLedgerCloseTime };
    }
    const envelope = (res as { envelopeXdr?: xdr.TransactionEnvelope }).envelopeXdr;
    if (!envelope) return { state: "mismatch", reason: "The network returned no transaction body" };
    if (!isAttemptAtChunk(envelope, network, signable)) {
      return {
        state: "mismatch",
        reason: "That transaction is not this chunk's call with this chunk's authorization",
      };
    }
    if (res.status !== "SUCCESS") {
      return { state: "failed", reason: "The transaction failed on the network" };
    }
    const entry = addressCredentials(parseAccountEntry(signable));
    const nonces = consumedNonces(res.resultMetaXdr);
    if (!entry) return { state: "mismatch", reason: "The chunk has no account authorization" };
    if (nonces === undefined) {
      return { state: "mismatch", reason: "The transaction's ledger changes could not be read" };
    }
    const account = Address.fromScAddress(entry.address).toString();
    if (!nonces.some((n) => n.address === account && n.nonce === entry.nonce.toString())) {
      return {
        state: "mismatch",
        reason: "That transaction succeeded without using this chunk's authorization",
      };
    }
    return { state: "executed", ledger: res.ledger };
  }
  if (!isClassicChunk(signable)) return { state: "mismatch", reason: "Unknown kind of chunk" };
  if (!chain.horizon) throw new Error("A Horizon connection is needed to confirm a classic chunk");
  let record: {
    hash: string;
    successful: boolean;
    ledger_attr?: number;
    inner_transaction?: { hash: string };
  };
  try {
    record = (await chain.horizon
      .transactions()
      .transaction(txHash)
      .call()) as unknown as typeof record;
  } catch (e) {
    if ((e as { response?: { status?: number } }).response?.status === 404)
      return { state: "pending" };
    throw e;
  }
  if (record.hash !== signable.txHash && record.inner_transaction?.hash !== signable.txHash) {
    return { state: "mismatch", reason: "That transaction is not this chunk's transaction" };
  }
  if (record.successful) {
    return { state: "executed", ledger: Number(record.ledger_attr ?? 0) };
  }
  return { state: "failed", reason: "The transaction failed on the network" };
}

/**
 * The transaction is an attempt at this chunk: it invokes exactly the chunk's call (contract,
 * function and every argument) and carries the chunk's own authorization entry (same account,
 * nonce and call tree). The host accepts a transaction that merely rides along with an unused
 * entry (observed on testnet), so carrying the entry proves nothing alone.
 */
function isAttemptAtChunk(
  envelope: xdr.TransactionEnvelope,
  network: NetworkConfig,
  signable: Parameters<typeof parseAccountEntry>[0],
): boolean {
  const tx = TransactionBuilder.fromXDR(envelope.toXDR("base64"), network.passphrase);
  const inner = "innerTransaction" in tx ? tx.innerTransaction : tx;
  if (inner.operations.length !== 1) return false;
  const op = inner.operations[0];
  if (op?.type !== "invokeHostFunction") return false;
  if (op.func.type !== "hostFunctionTypeInvokeContract") return false;
  const call = op.func.invokeContract;
  if (
    Address.fromScAddress(call.contractAddress).toString() !== signable.call.contract ||
    fromUtf8(call.functionName.bytes) !== signable.call.function ||
    call.args.length !== signable.call.args.length ||
    !call.args.every((a, i) => toBase64(a.toXDR()) === signable.call.args[i])
  ) {
    return false;
  }
  const wanted = parseAccountEntry(signable);
  const wantedCred = addressCredentials(wanted);
  if (!wantedCred) return false;
  for (const entry of op.auth ?? []) {
    const cred = addressCredentials(entry);
    if (!cred) continue;
    if (
      sameXdr(cred.address, wantedCred.address) &&
      cred.nonce.toString() === wantedCred.nonce.toString() &&
      sameXdr(entry.rootInvocation, wanted.rootInvocation)
    ) {
      return true;
    }
  }
  return false;
}
