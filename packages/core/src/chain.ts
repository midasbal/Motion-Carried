import {
  Account,
  Address,
  Contract,
  type Keypair,
  Operation,
  type rpc,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import { toHex } from "./bytes.js";
import { contractErrorFromEvents, explainError } from "./errors.js";
import type { NetworkConfig } from "./network.js";
import { assertSigningAllowed } from "./network.js";

/** A source account that can be cloned, so building a transaction never advances a shared sequence number. */
export async function freshAccount(server: rpc.Server, publicKey: string): Promise<Account> {
  const a = await server.getAccount(publicKey);
  return new Account(a.accountId(), a.sequenceNumber());
}

/** Wasm hash (hex) of a deployed contract instance, read from the ledger. */
export async function fetchContractWasmHash(
  server: rpc.Server,
  contractId: string,
): Promise<string> {
  const res = await server.getLedgerEntries(new Contract(contractId).getFootprint());
  const entry = res.entries[0];
  if (!entry) throw new Error(`Contract ${contractId} was not found on the network`);
  const data = entry.val.type === "contractData" ? entry.val.contractData : undefined;
  const exec = data?.val.type === "scvContractInstance" ? data.val.instance.executable : undefined;
  if (exec?.type !== "contractExecutableWasm") {
    throw new Error(`Contract ${contractId} is not a wasm contract`);
  }
  return toHex(exec.wasmHash.value);
}

export interface TxOutcome {
  readonly hash: string;
  readonly ledger: number;
  readonly status: "SUCCESS" | "FAILED";
  readonly returnValue?: xdr.ScVal;
  readonly raw: rpc.Api.GetSuccessfulTransactionResponse | rpc.Api.GetFailedTransactionResponse;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * No result for a transaction yet. This is not a failure: a transaction that was accepted can still
 * land inside its time bound after the caller stopped waiting. Check the hash before sending anything again.
 */
export class TransactionUnknown extends Error {
  readonly hash: string;
  constructor(hash: string, attempts: number) {
    super(
      `No result for transaction ${hash} after ${attempts} checks. It may still land; look the hash up before sending anything again.`,
    );
    this.name = "TransactionUnknown";
    this.hash = hash;
  }
}

/** Poll until the transaction is final. Throws TransactionUnknown if no result shows up in time. */
export async function waitForTransaction(
  server: rpc.Server,
  hash: string,
  attempts = 40,
  intervalMs = 1500,
): Promise<TxOutcome> {
  for (let i = 0; i < attempts; i++) {
    const r = await server.getTransaction(hash);
    if (r.status === "SUCCESS") {
      return { hash, ledger: r.ledger, status: "SUCCESS", returnValue: r.returnValue, raw: r };
    }
    if (r.status === "FAILED") return { hash, ledger: r.ledger, status: "FAILED", raw: r };
    await sleep(intervalMs);
  }
  throw new TransactionUnknown(hash, attempts);
}

export interface InvokeParams {
  readonly contract: string;
  readonly function: string;
  readonly args: readonly xdr.ScVal[];
}

/**
 * Invoke a contract with the source account as the only authorizer (for example a
 * funder moving its own tokens, or deploying). Uses a recording simulation, then
 * submits with the resources and entries that simulation returned; this is safe
 * only because the source account's own signature authorizes everything.
 */
export async function invokeAsSource(
  server: rpc.Server,
  network: NetworkConfig,
  source: Keypair,
  params: InvokeParams,
): Promise<TxOutcome> {
  assertSigningAllowed(network);
  const account = await freshAccount(server, source.publicKey());
  const built = new TransactionBuilder(account, {
    fee: "1000000",
    networkPassphrase: network.passphrase,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: params.contract,
        function: params.function,
        args: [...params.args],
      }),
    )
    .setTimeout(120)
    .build();
  const prepared = await server.prepareTransaction(built);
  prepared.sign(source);
  const sent = await server.sendTransaction(prepared);
  refuseUnlessAccepted(sent);
  return waitForTransaction(server, sent.hash);
}

/**
 * Throw unless the network took the transaction. Only PENDING and DUPLICATE mean it did; ERROR and
 * TRY_AGAIN_LATER mean nothing was accepted, and any other answer is not trusted as acceptance.
 */
export function refuseUnlessAccepted(sent: {
  readonly status: string;
  readonly errorResult?: xdr.TransactionResult;
}): void {
  if (sent.status === "PENDING" || sent.status === "DUPLICATE") return;
  if (sent.status === "TRY_AGAIN_LATER") {
    throw new Error(
      "Submission refused: the network is busy and did not take it. Nothing was sent; try again shortly.",
    );
  }
  throw new Error(
    `Submission refused: ${sent.errorResult?.toXDR("base64") ?? `status ${sent.status}`}`,
  );
}

/**
 * An Error when a simulation says an entry it needs has been archived, else undefined. A read that
 * needs a restore must not look like an empty or failed answer: the entry exists and a paid restore brings it back.
 */
export function archivedReadError(sim: unknown, what: string): Error | undefined {
  const s = sim as { restorePreamble?: { minResourceFee?: string } };
  if (s.restorePreamble === undefined || s.restorePreamble.minResourceFee === undefined) {
    return undefined;
  }
  return new Error(
    `${what} needs data that has been archived (its rent ran out). It must be restored first, which costs about ${s.restorePreamble.minResourceFee} stroops.`,
  );
}

export function addressOf(value: xdr.ScVal): string {
  if (value.type !== "scvAddress") throw new Error("Expected an address value");
  return Address.fromScAddress(value.address).toString();
}

/**
 * Call a view function through a simulation and return its result. Nothing is
 * signed or submitted. `source` only has to be an existing account.
 */
export async function readContract(
  server: rpc.Server,
  network: NetworkConfig,
  source: string,
  contract: string,
  fn: string,
  args: readonly xdr.ScVal[],
): Promise<xdr.ScVal> {
  const account = await freshAccount(server, source);
  const tx = new TransactionBuilder(account, {
    fee: "1000000",
    networkPassphrase: network.passphrase,
  })
    .addOperation(Operation.invokeContractFunction({ contract, function: fn, args: [...args] }))
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if ("error" in sim) {
    const why = explainError(contractErrorFromEvents(sim.events) ?? sim.error);
    throw new Error(`${fn} could not be read: ${why.message} (${why.name})`);
  }
  const archived = archivedReadError(sim, `Reading ${fn}`);
  if (archived) throw archived;
  if (!sim.result) throw new Error(`${fn} returned nothing`);
  return sim.result.retval;
}
