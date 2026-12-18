import {
  type Account,
  Address,
  type Keypair,
  Operation,
  type rpc,
  type Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { fromBase64, toHex } from "../bytes.js";
import { freshAccount, type TxOutcome, waitForTransaction } from "../chain.js";
import { contractErrorFromEvents, explainError } from "../errors.js";
import { assertSigningAllowed, type NetworkConfig, networkByName } from "../network.js";
import { type Approval, assembleAuthEntries } from "./approvals.js";
import { type SmartProposal, verifySmartProposal } from "./proposal.js";

/**
 * Simulation discipline. A recording-mode simulation (the one run when a proposal
 * is drafted, before any signature exists) is good for decoding and for a rough
 * cost. Its resources are not valid once signatures are attached: submitting one
 * trapped on chain and burned the fee (observed on testnet). So the only way to get a
 * transaction this library will submit is prepareExecution, which attaches every
 * signature and runs an enforcing simulation of the exact transaction.
 */
const ISSUER = Symbol("ReadyToSubmit");

/** Extra headroom on the simulated resource fee. */
export const RESOURCE_FEE_MARGIN_PERCENT = 20;
const INCLUSION_FEE_STROOPS = 100_000n;

/** What the enforcing simulation measured. Events are the contract events that count toward the per-transaction cap. */
export interface ExecutionCost {
  readonly instructions: number;
  readonly readBytes: number;
  readonly writeBytes: number;
  readonly readEntries: number;
  readonly writeEntries: number;
  readonly eventBytes: number;
}

/** Total XDR size of the contract events (not diagnostics) in a simulation or transaction. */
export function contractEventBytes(events: readonly xdr.DiagnosticEvent[]): number {
  let total = 0;
  for (const e of events) {
    if (e.event.type.name === "contract") total += e.event.toXDR().length;
  }
  return total;
}

/**
 * The network's cap on contract event bytes in one transaction. The simulation does
 * not enforce it: a transaction over the cap simulates fine and then fails on
 * submission with resource_limit_exceeded (seen on testnet at 16892 of 16384 bytes),
 * so prepareExecution checks it itself.
 */
export const EVENT_BYTES_LIMIT = 16_384;

export class ReadyToSubmit {
  readonly mode = "enforce" as const;
  readonly network: NetworkConfig;
  readonly proposalDigest: string;
  readonly minResourceFee: string;
  readonly cost: ExecutionCost;
  /** Unsigned transaction ready for the fee payer's signature. */
  readonly transaction: Transaction;
  private readonly rebuild: (account: Account) => Transaction;

  constructor(
    token: typeof ISSUER,
    parts: {
      network: NetworkConfig;
      proposalDigest: string;
      minResourceFee: string;
      cost: ExecutionCost;
      transaction: Transaction;
      rebuild: (account: Account) => Transaction;
    },
  ) {
    if (token !== ISSUER) {
      throw new Error("A ReadyToSubmit value can only be produced by prepareExecution");
    }
    this.network = parts.network;
    this.proposalDigest = parts.proposalDigest;
    this.minResourceFee = parts.minResourceFee;
    this.cost = parts.cost;
    this.transaction = parts.transaction;
    this.rebuild = parts.rebuild;
  }

  /** The same transaction on a fresh sequence number, for one retry after a stale sequence. */
  withAccount(account: Account): Transaction {
    return this.rebuild(account);
  }
}

export function isReadyToSubmit(value: unknown): value is ReadyToSubmit {
  return value instanceof ReadyToSubmit;
}

export class ExecutionRefused extends Error {
  readonly detail: string;
  constructor(message: string, detail: string) {
    super(message);
    this.name = "ExecutionRefused";
    this.detail = detail;
  }
}

const withMargin = (fee: bigint): bigint =>
  (fee * BigInt(100 + RESOURCE_FEE_MARGIN_PERCENT) + 99n) / 100n;

function hostFunctionFor(p: SmartProposal): xdr.HostFunction {
  return xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({
      contractAddress: new Address(p.call.contract).toScAddress(),
      functionName: p.call.function,
      args: p.call.args.map((a) => xdr.ScVal.fromXDR(fromBase64(a))),
    }),
  );
}

export interface PrepareOptions {
  /** The funded account that pays the fee and submits. It does not have to be a signer. */
  readonly payer: string;
}

/**
 * Attach every approval, run an enforcing simulation of the exact transaction and
 * return the only submittable value. Throws ExecutionRefused with a plain
 * explanation when the network would reject it.
 */
export async function prepareExecution(
  server: rpc.Server,
  proposal: SmartProposal,
  approvals: readonly Approval[],
  options: PrepareOptions,
): Promise<ReadyToSubmit> {
  const network = networkByName(proposal.network);
  assertSigningAllowed(network);
  const verified = verifySmartProposal(proposal);
  const latest = (await server.getLatestLedger()).sequence;
  if (proposal.expiryLedger <= latest) {
    throw new ExecutionRefused(
      "The proposal has expired.",
      `expiry ledger ${proposal.expiryLedger}, current ${latest}`,
    );
  }
  const auth = await assembleAuthEntries(proposal, approvals);
  const func = hostFunctionFor(proposal);
  const build = (account: Account, fee: bigint, data?: xdr.SorobanTransactionData): Transaction => {
    const b = new TransactionBuilder(account, {
      fee: fee.toString(),
      networkPassphrase: network.passphrase,
    })
      .addOperation(Operation.invokeHostFunction({ func, auth }))
      .setTimeout(120);
    if (data) b.setSorobanData(data);
    return b.build();
  };
  const probe = build(await freshAccount(server, options.payer), 10_000_000n);
  const sim = await server.simulateTransaction(probe, undefined, "enforce");
  if ("error" in sim) {
    const why = explainError(contractErrorFromEvents(sim.events) ?? sim.error);
    throw new ExecutionRefused(why.message, sim.error);
  }
  const eventBytes = contractEventBytes(sim.events);
  if (eventBytes > EVENT_BYTES_LIMIT) {
    throw new ExecutionRefused(
      "This transaction would emit more event data than the network allows in one transaction. Split the payouts into smaller batches.",
      `${eventBytes} of ${EVENT_BYTES_LIMIT} event bytes`,
    );
  }
  const resourceFee = withMargin(BigInt(sim.minResourceFee));
  const dataBuilder = sim.transactionData.setResourceFee(resourceFee);
  const data = dataBuilder.build();
  const resources = data.resources;
  const total = INCLUSION_FEE_STROOPS + resourceFee;
  const make = (account: Account): Transaction => build(account, total, data);
  return new ReadyToSubmit(ISSUER, {
    network,
    proposalDigest: toHex(verified.digest),
    minResourceFee: sim.minResourceFee,
    cost: {
      instructions: resources.instructions,
      readBytes: resources.diskReadBytes,
      writeBytes: resources.writeBytes,
      readEntries: resources.footprint.readOnly.length + resources.footprint.readWrite.length,
      writeEntries: resources.footprint.readWrite.length,
      eventBytes,
    },
    transaction: make(await freshAccount(server, options.payer)),
    rebuild: make,
  });
}

/** Sign with the fee payer and submit. One retry if the sequence number was stale. */
export async function submitExecution(
  server: rpc.Server,
  ready: ReadyToSubmit,
  payer: Keypair,
  /** Called with the transaction hash after signing and before sending, so it can be recorded first. */
  beforeSend?: (hash: string) => void,
): Promise<TxOutcome> {
  if (!isReadyToSubmit(ready)) throw new Error("Only a prepared execution can be submitted");
  assertSigningAllowed(ready.network);
  let tx = ready.transaction;
  for (let attempt = 0; attempt < 2; attempt++) {
    tx.sign(payer);
    beforeSend?.(toHex(tx.hash()));
    const sent = await server.sendTransaction(tx);
    if (sent.status !== "ERROR") return waitForTransaction(server, sent.hash);
    const text = sent.errorResult?.toXDR("base64") ?? "";
    if (attempt === 0 && sent.errorResult?.result.type === "txBadSeq") {
      tx = ready.withAccount(await freshAccount(server, payer.publicKey()));
      continue;
    }
    throw new Error(`Submission refused: ${text || "unknown error"}`);
  }
  throw new Error("Submission failed");
}
