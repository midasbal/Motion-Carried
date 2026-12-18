import { type Horizon, type rpc, TransactionBuilder, type xdr } from "@stellar/stellar-sdk";
import { addressCredentials, parseAccountEntry } from "../accounts/proposal.js";
import type { NetworkConfig } from "../network.js";
import { type ChunkRecord, isClassicChunk, isSmartChunk } from "../proposals/model.js";

/** What the chain says about a transaction a client claims executed a chunk. */
export type ChunkConfirmation =
  | { readonly state: "executed"; readonly ledger: number }
  | { readonly state: "failed"; readonly reason: string }
  | { readonly state: "pending" }
  | { readonly state: "mismatch"; readonly reason: string };

const sameXdr = (a: { toXDR(): Uint8Array }, b: { toXDR(): Uint8Array }): boolean => {
  const x = a.toXDR();
  const y = b.toXDR();
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

/**
 * Read a transaction from the chain and decide whether it is the execution of this chunk. Smart:
 * the transaction must carry the chunk's own authorization entry (same account, nonce and call
 * tree). Classic: the transaction is the chunk's transaction, or a fee bump around it.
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
    if (res.status === "NOT_FOUND") return { state: "pending" };
    const envelope = (res as { envelopeXdr?: xdr.TransactionEnvelope }).envelopeXdr;
    if (!envelope) return { state: "mismatch", reason: "The network returned no transaction body" };
    if (!carriesEntry(envelope, network, signable)) {
      return {
        state: "mismatch",
        reason: "That transaction does not carry this chunk's authorization",
      };
    }
    if (res.status === "SUCCESS") return { state: "executed", ledger: res.ledger };
    return { state: "failed", reason: "The transaction failed on the network" };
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

function carriesEntry(
  envelope: xdr.TransactionEnvelope,
  network: NetworkConfig,
  signable: Parameters<typeof parseAccountEntry>[0],
): boolean {
  const tx = TransactionBuilder.fromXDR(envelope.toXDR("base64"), network.passphrase);
  const inner = "innerTransaction" in tx ? tx.innerTransaction : tx;
  const wanted = parseAccountEntry(signable);
  const wantedCred = addressCredentials(wanted);
  if (!wantedCred) return false;
  for (const op of inner.operations) {
    if (op.type !== "invokeHostFunction") continue;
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
  }
  return false;
}
