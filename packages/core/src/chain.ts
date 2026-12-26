import {
  Account,
  Address,
  Contract,
  type Keypair,
  Operation,
  type rpc,
  SorobanDataBuilder,
  type Transaction,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import { toHex } from "./bytes.js";
import { contractErrorFromEvents, type ExplainedError, explainError } from "./errors.js";
import type { NetworkConfig } from "./network.js";
import { assertSigningAllowed, isTransient, RpcDidNotAnswer } from "./network.js";
import { archivedReadError } from "./rent/archived.js";
import { NetworkBusy } from "./send.js";
import { asTxSigner, type TxSigner } from "./signer.js";
import { prepareSorobanTransaction, sendSoroban } from "./soroban-send.js";

/** A source account that can be cloned, so building a transaction never advances a shared sequence number. */
export async function freshAccount(server: rpc.Server, publicKey: string): Promise<Account> {
  const a = await server.getAccount(publicKey);
  return new Account(a.accountId(), a.sequenceNumber());
}

/**
 * The network holds no live instance of this contract. It either never existed or its instance has
 * been archived: a simulation tells the two apart (an archived one names a restore).
 */
export class ContractNotFound extends Error {
  readonly contract: string;
  constructor(contract: string) {
    super(`Contract ${contract} was not found on the network`);
    this.name = "ContractNotFound";
    this.contract = contract;
  }
}

/** Wasm hash (hex) of a deployed contract instance, read from the ledger. */
export async function fetchContractWasmHash(
  server: rpc.Server,
  contractId: string,
): Promise<string> {
  const res = await server.getLedgerEntries(new Contract(contractId).getFootprint());
  const entry = res.entries[0];
  if (!entry) throw new ContractNotFound(contractId);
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
  readonly attempts: number;
  /** How long the wait lasted, in seconds. */
  readonly seconds: number;
  constructor(hash: string, attempts: number, seconds: number, more = "") {
    super(
      `No result for transaction ${hash} after ${attempts} checks over about ${seconds} seconds. The network took it and it may still land: look the hash up on a ledger explorer or ask the RPC for it (getTransaction) before sending anything again.${more ? ` ${more}` : ""}`,
    );
    this.name = "TransactionUnknown";
    this.hash = hash;
    this.attempts = attempts;
    this.seconds = seconds;
  }
}

/** The transactions this product sends are valid for 120 seconds, so that is how long a result is waited for. */
export const TRANSACTION_WAIT_SECONDS = 120;
const POLL_INTERVAL_MS = 1500;

/** How many lookups of a sent transaction may go unanswered before the wait ends as unknown. */
const SILENT_LOOKUPS = 4;

/**
 * Poll until the transaction is final, for as long as the transaction itself can still land. A
 * lookup that fails for a moment (a busy or restarting node) counts as "no result yet", not as an
 * outcome. Throws TransactionUnknown if no result shows up in time.
 */
export async function waitForTransaction(
  server: rpc.Server,
  hash: string,
  attempts = Math.ceil((TRANSACTION_WAIT_SECONDS * 1000) / POLL_INTERVAL_MS),
  intervalMs = POLL_INTERVAL_MS,
): Promise<TxOutcome> {
  // A lookup the node never answers is also "no result yet", a few times: the transaction is already
  // sent, so ending the wait early would only hide it. After that the wait ends as unknown, which says so.
  // The wait is bounded by the clock, not by the number of asks: each ask may itself retry for about
  // twenty seconds when the node answers 503, and the transaction cannot land after its own time bound.
  let silent = 0;
  const started = Date.now();
  const windowMs = attempts * intervalMs;
  const waited = (): number => Math.round((Date.now() - started) / 1000);
  let asked = 0;
  while (asked < attempts && Date.now() - started <= windowMs) {
    asked++;
    try {
      const r = await server.getTransaction(hash);
      if (r.status === "SUCCESS") {
        return { hash, ledger: r.ledger, status: "SUCCESS", returnValue: r.returnValue, raw: r };
      }
      if (r.status === "FAILED") return { hash, ledger: r.ledger, status: "FAILED", raw: r };
    } catch (e) {
      if (e instanceof RpcDidNotAnswer) {
        silent++;
        if (silent >= SILENT_LOOKUPS) throw new TransactionUnknown(hash, asked, waited());
      } else if (!isTransient(e)) throw e;
    }
    await sleep(intervalMs);
  }
  throw new TransactionUnknown(hash, asked, waited());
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
  who: Keypair | TxSigner,
  params: InvokeParams,
): Promise<TxOutcome> {
  assertSigningAllowed(network);
  const source = asTxSigner(who);
  const account = await freshAccount(server, source.publicKey);
  const built = new TransactionBuilder(account, {
    fee: (await inclusionFee(server)).toString(),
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
  const { sent, hash } = await sendSoroban(
    server,
    source,
    await prepareSorobanTransaction(server, built),
    network.passphrase,
  );
  refuseUnlessAccepted(sent);
  return waitForTransaction(server, hash);
}

/** What the result codes a refused submission usually carries mean, in words for the person who sent it. */
const SUBMISSION_CODES: Readonly<Record<string, string>> = {
  txInsufficientBalance:
    "the paying account's balance cannot cover the whole fee the transaction bids, which is more than its price",
  txInsufficientFee: "the fee bid is below what the network asks for right now",
  txBadSeq: "the account's sequence number was not the next one",
  txTooLate: "the transaction's time bound had passed",
  txTooEarly: "the transaction's time bound had not begun",
  txNoAccount: "the paying account does not exist on this network",
  txBadAuth: "the signatures do not authorize the paying account",
  txSorobanInvalid: "the network found the transaction's contract data invalid",
};

/** The result code of a refused transaction; for a fee-bump whose inner transaction failed, the code of the inner one. */
export function resultCodeOf(errorResult: xdr.TransactionResult): string {
  const outer = errorResult.result;
  if (outer.type === "txFeeBumpInnerFailed") {
    const inner = (outer.value as { result?: { result?: { type?: string } } } | undefined)?.result
      ?.result?.type;
    if (inner !== undefined) return inner;
  }
  return outer.type;
}

/**
 * A refused submission in words: the result code's name and what it means when it is a common one,
 * with the result XDR kept for anyone who needs the detail.
 */
export function submissionRefusal(errorResult: xdr.TransactionResult): string {
  const code = resultCodeOf(errorResult);
  const meaning = SUBMISSION_CODES[code];
  return `${meaning ? `${meaning} (${code})` : `result code ${code}`}; result XDR ${errorResult.toXDR("base64")}`;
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
  if (sent.status === "TRY_AGAIN_LATER") throw new NetworkBusy(1);
  throw new Error(
    `Submission refused: ${sent.errorResult ? submissionRefusal(sent.errorResult) : `status ${sent.status}`}`,
  );
}

export function addressOf(value: xdr.ScVal): string {
  if (value.type !== "scvAddress") throw new Error("Expected an address value");
  return Address.fromScAddress(value.address).toString();
}

/** The simulation's reason a view call failed. Not a contract the call can run on is told apart from a call that failed. */
export class ContractReadError extends Error {
  readonly fn: string;
  readonly contract: string;
  readonly reason: ExplainedError;
  constructor(fn: string, contract: string, reason: ExplainedError) {
    super(`${fn} could not be read: ${reason.message} (${reason.name})`);
    this.name = "ContractReadError";
    this.fn = fn;
    this.contract = contract;
    this.reason = reason;
  }

  /** True when the contract has no function of that name, the host's own answer for a call it cannot find. */
  get missingFunction(): boolean {
    return this.reason.name === "WasmVm, MissingValue";
  }
}

/** What a simulation is for, so an archived entry can be named in words and the command that restores it. */
export interface SimulateOptions {
  /** The call in a few words, for example "Reading get_threshold of C...". */
  readonly what: string;
  /** The contract or treasury the restore command names. */
  readonly target?: string;
  readonly authMode?: rpc.Api.SimulationAuthMode;
}

/**
 * Simulate a transaction. The one place every read and draft goes through, so an archived entry is
 * always named the same way: when the answer says an entry must be restored (a restore preamble, with
 * or without an error beside it) it throws `ArchivedEntryError` before anything else is looked at.
 * The SDK drops the preamble from a response that carries an error, so on an error the raw
 * response is read too. Otherwise returns the answer, an error answer included, for the caller to word.
 */
export async function simulate(
  server: rpc.Server,
  tx: Transaction,
  options: SimulateOptions,
): Promise<rpc.Api.SimulateTransactionSuccessResponse | rpc.Api.SimulateTransactionErrorResponse> {
  const sim = await server.simulateTransaction(tx, undefined, options.authMode);
  if (!("error" in sim)) {
    const archived = archivedReadError(sim, options.what, options.target);
    if (archived) throw archived;
    return sim;
  }
  const raw = await server._simulateTransaction(tx, undefined, options.authMode);
  const preamble = raw.restorePreamble;
  if (preamble && preamble.transactionData !== "") {
    const archived = archivedReadError(
      {
        restorePreamble: {
          minResourceFee: preamble.minResourceFee,
          transactionData: new SorobanDataBuilder(preamble.transactionData),
        },
      },
      options.what,
      options.target,
    );
    if (archived) throw archived;
  }
  return sim;
}

/**
 * Simulate a call of a contract function and return the successful answer: its result and the
 * resources and footprint it needs. Nothing is signed or submitted. `source` is only the address the
 * simulation is made from: it need not exist on the network, so the same address reads testnet and
 * mainnet. A failed call raises `ContractReadError`, an archived entry `ArchivedEntryError`.
 */
export async function simulateRead(
  server: rpc.Server,
  network: NetworkConfig,
  source: string,
  contract: string,
  fn: string,
  args: readonly xdr.ScVal[],
): Promise<rpc.Api.SimulateTransactionSuccessResponse> {
  const tx = new TransactionBuilder(new Account(source, "0"), {
    fee: "1000000",
    networkPassphrase: network.passphrase,
  })
    .addOperation(Operation.invokeContractFunction({ contract, function: fn, args: [...args] }))
    .setTimeout(60)
    .build();
  const sim = await simulate(server, tx, {
    what: `Reading ${fn} of ${contract}`,
    target: contract,
  });
  if ("error" in sim) {
    throw new ContractReadError(
      fn,
      contract,
      explainError(contractErrorFromEvents(sim.events) ?? sim.error),
    );
  }
  return sim;
}

/** Call a view function through a simulation and return its result (see `simulateRead`). */
export async function readContract(
  server: rpc.Server,
  network: NetworkConfig,
  source: string,
  contract: string,
  fn: string,
  args: readonly xdr.ScVal[],
): Promise<xdr.ScVal> {
  const sim = await simulateRead(server, network, source, contract, fn, args);
  if (!sim.result) throw new Error(`${fn} returned nothing`);
  return sim.result.retval;
}

/** Never bid less than this for inclusion, in stroops: the bid is a ceiling, and the network charges the going rate. */
export const INCLUSION_FEE_FLOOR_STROOPS = 100_000n;
/** Never bid more than this, in stroops, so a freak fee statistic cannot drain a payer. */
export const INCLUSION_FEE_CAP_STROOPS = 5_000_000n;

/**
 * What to bid for inclusion of a Soroban transaction: the 90th percentile of what recent ledgers
 * paid (so the bid still wins when the network is congested), kept between a floor and a cap. When
 * the fee statistics cannot be read it is the floor. A bid is a ceiling: the network charges the
 * rate that applies and the rest stays with the payer.
 */
export async function inclusionFee(server: rpc.Server): Promise<bigint> {
  try {
    const p90 = BigInt((await server.getFeeStats()).sorobanInclusionFee.p90);
    if (p90 < INCLUSION_FEE_FLOOR_STROOPS) return INCLUSION_FEE_FLOOR_STROOPS;
    return p90 > INCLUSION_FEE_CAP_STROOPS ? INCLUSION_FEE_CAP_STROOPS : p90;
  } catch {
    return INCLUSION_FEE_FLOOR_STROOPS;
  }
}
