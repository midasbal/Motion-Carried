import {
  Address,
  type Horizon,
  type rpc,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import { consumedNonces, nonceLedgerKey } from "../accounts/nonce.js";
import { addressCredentials, parseAccountEntry, type SmartProposal } from "../accounts/proposal.js";
import { fromUtf8, toBase64 } from "../bytes.js";
import { describeResultCodes, resultCodesOfXdr } from "../classic/result.js";
import type { NetworkConfig } from "../network.js";
import { type ChunkRecord, isClassicChunk, isSmartChunk } from "../proposals/model.js";

/** What the chain says about a transaction a client claims executed a chunk. */
export type ChunkConfirmation =
  | {
      readonly state: "executed";
      readonly ledger: number;
      /** The chunk's authorization was used through another contract that called the chunk's call. */
      readonly wrapped?: true;
    }
  | { readonly state: "failed"; readonly reason: string }
  /**
   * Not on the chain (yet). `oldestLedger` and `oldestLedgerCloseTime` (unix seconds) are the start
   * of what the RPC still remembers; a smart transaction older than that cannot be looked up.
   */
  | {
      readonly state: "pending";
      readonly oldestLedger?: number;
      readonly oldestLedgerCloseTime?: number;
    }
  /**
   * The transaction is not this chunk's execution, or it could not be judged. `unreadable` is set when
   * the transaction is on the chain but its body or its ledger changes could not be read here, so
   * nothing may be concluded from it: such a chunk is never released.
   */
  | { readonly state: "mismatch"; readonly reason: string; readonly unreadable?: true };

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
      return {
        state: "pending",
        oldestLedger: res.oldestLedger,
        oldestLedgerCloseTime: res.oldestLedgerCloseTime,
      };
    }
    const envelope = (res as { envelopeXdr?: xdr.TransactionEnvelope }).envelopeXdr;
    if (!envelope) {
      return {
        state: "mismatch",
        reason: "The network returned no transaction body",
        unreadable: true,
      };
    }
    const attempt = attemptAtChunk(envelope, network, signable);
    if (!attempt) {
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
      return {
        state: "mismatch",
        reason: "The transaction's ledger changes could not be read",
        unreadable: true,
      };
    }
    const account = Address.fromScAddress(entry.address).toString();
    if (!nonces.some((n) => n.address === account && n.nonce === entry.nonce.toString())) {
      return {
        state: "mismatch",
        reason: "That transaction succeeded without using this chunk's authorization",
      };
    }
    return attempt === "wrapped"
      ? { state: "executed", ledger: res.ledger, wrapped: true }
      : { state: "executed", ledger: res.ledger };
  }
  if (!isClassicChunk(signable)) return { state: "mismatch", reason: "Unknown kind of chunk" };
  if (!chain.horizon) throw new Error("A Horizon connection is needed to confirm a classic chunk");
  let record: {
    hash: string;
    successful: boolean;
    ledger_attr?: number;
    result_xdr?: string;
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
  const codes = record.result_xdr ? resultCodesOfXdr(record.result_xdr) : undefined;
  return {
    state: "failed",
    reason: codes
      ? `The transaction failed on the network: ${describeResultCodes(codes)}`
      : "The transaction failed on the network",
  };
}

/**
 * The transaction is an attempt at this chunk. It carries the chunk's own authorization entry (same
 * account, nonce and call tree), and either invokes exactly the chunk's call itself ("direct") or
 * invokes another contract that does ("wrapped"). The host takes an authorization entry for any
 * call in the tree, so anyone holding the approvals can use them through a wrapper contract
 * (observed on testnet: the payment is made exactly as approved). Carrying the entry proves
 * nothing alone, because the host also accepts an entry it never uses; the caller still requires a
 * successful transaction that consumed the entry's nonce, which only happens when the entry's call
 * ran. A wrapped attempt is accepted only when the chunk's own call is the entry's root call.
 */
function attemptAtChunk(
  envelope: xdr.TransactionEnvelope,
  network: NetworkConfig,
  signable: SmartProposal,
): "direct" | "wrapped" | undefined {
  const tx = TransactionBuilder.fromXDR(envelope.toXDR("base64"), network.passphrase);
  const inner = "innerTransaction" in tx ? tx.innerTransaction : tx;
  if (inner.operations.length !== 1) return undefined;
  const op = inner.operations[0];
  if (op?.type !== "invokeHostFunction") return undefined;
  if (op.func.type !== "hostFunctionTypeInvokeContract") return undefined;
  const wanted = parseAccountEntry(signable);
  const wantedCred = addressCredentials(wanted);
  if (!wantedCred) return undefined;
  const carries = (op.auth ?? []).some((entry) => {
    const cred = addressCredentials(entry);
    return (
      cred !== undefined &&
      sameXdr(cred.address, wantedCred.address) &&
      cred.nonce.toString() === wantedCred.nonce.toString() &&
      sameXdr(entry.rootInvocation, wanted.rootInvocation)
    );
  });
  if (!carries) return undefined;
  const sameCall = (c: xdr.InvokeContractArgs): boolean =>
    Address.fromScAddress(c.contractAddress).toString() === signable.call.contract &&
    fromUtf8(c.functionName.bytes) === signable.call.function &&
    c.args.length === signable.call.args.length &&
    c.args.every((a, i) => toBase64(a.toXDR()) === signable.call.args[i]);
  if (sameCall(op.func.invokeContract)) return "direct";
  const root = wanted.rootInvocation.function;
  if (root.type !== "sorobanAuthorizedFunctionTypeContractFn") return undefined;
  return sameCall(root.contractFn) ? "wrapped" : undefined;
}

/**
 * Find the transaction that used a smart chunk's authorization, with no hint from anyone: the
 * nonce entry the host left behind says in which ledger it was created, and that ledger's
 * transactions are searched for one that carries this chunk's entry. Returns the hash of a
 * candidate; the caller still confirms it with confirmChunk, which reads everything again.
 * Bounded by what the RPC keeps (about seven days) and by a few pages of one ledger; undefined
 * when the entry is gone, the ledger is older than the RPC's memory or nothing matches.
 */
export async function findChunkTransaction(
  server: rpc.Server,
  network: NetworkConfig,
  chunk: ChunkRecord,
): Promise<string | undefined> {
  const signable = chunk.signable;
  if (!isSmartChunk(signable)) return undefined;
  const cred = addressCredentials(parseAccountEntry(signable));
  if (!cred) return undefined;
  const found = await server.getLedgerEntries(
    nonceLedgerKey(signable.account, cred.nonce.toString()),
  );
  const at = found.entries[0]?.lastModifiedLedgerSeq;
  if (at === undefined) return undefined;
  const pageSize = 200;
  let page = await server.getTransactions({ startLedger: at, pagination: { limit: pageSize } });
  for (let i = 0; i < 3; i++) {
    for (const t of page.transactions) {
      if (t.ledger > at) return undefined;
      if (
        t.ledger === at &&
        t.status === "SUCCESS" &&
        attemptAtChunk(t.envelopeXdr, network, signable)
      ) {
        return t.txHash;
      }
    }
    if (page.transactions.length < pageSize) return undefined;
    page = await server.getTransactions({ pagination: { cursor: page.cursor, limit: pageSize } });
  }
  return undefined;
}
