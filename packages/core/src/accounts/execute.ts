import {
  type Account,
  Address,
  type Keypair,
  Operation,
  type rpc,
  type SorobanDataBuilder,
  type Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { fromBase64, toHex } from "../bytes.js";
import { freshAccount, type TxOutcome, waitForTransaction } from "../chain.js";
import type { ClassicAccountInfo } from "../classic/threshold.js";
import { contractErrorFromEvents, explainError } from "../errors.js";
import { assertSigningAllowed, type NetworkConfig, networkByName } from "../network.js";
import {
  type Approval,
  approvalSigner,
  assembleAuthEntries,
  classicDelegateShortfall,
} from "./approvals.js";
import { type BalanceCheckSummary, checkSimulatedBalances } from "./balances.js";
import {
  assertPinned,
  chainReader,
  type PinTarget,
  policiesOfRules,
  type WasmHashReader,
} from "./pins.js";
import { type ContextSummary, type SmartProposal, verifySmartProposal } from "./proposal.js";
import {
  type EventLike,
  expectedTransfers,
  ReconciliationFailed,
  reconcileTransfers,
  transferEventsOf,
} from "./reconcile.js";
import { TESTNET_POLICIES } from "./template.js";

/**
 * Simulation discipline. A recording-mode simulation (the one run when a proposal
 * is drafted, before any signature exists) is good for decoding and for a rough
 * cost. Its resources are not valid once signatures are attached: submitting one
 * trapped on chain and burned the fee (observed on testnet). So the only way to get a
 * transaction this library will submit is prepareExecution, which attaches every
 * signature and runs an enforcing simulation of the exact transaction.
 */
const ISSUER = Symbol("ReadyToSubmit");

/**
 * Extra headroom on the simulated resource fee and on the instruction, read and write budgets the
 * transaction asks for (a transaction that runs a little over its budget is trapped on chain and
 * still pays the fee). The budgets are capped at the network's per-transaction limits.
 */
export const RESOURCE_FEE_MARGIN_PERCENT = 20;
const MAX_INSTRUCTIONS = 100_000_000;
const MAX_READ_BYTES = 200_000;
const MAX_WRITE_BYTES = 132_096;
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
  /** What the balance layer did for this execution; print it with describeBalanceCheck. */
  readonly balances: BalanceCheckSummary;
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
      balances: BalanceCheckSummary;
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
    this.balances = parts.balances;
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

/**
 * An entry the transaction needs has been archived (its rent ran out). The network will not run
 * the call until the entry is restored. Restoring is a separate, paid operation; this error names
 * what needs it and the price the simulation gave, so a person can decide.
 */
export class RestoreNeeded extends ExecutionRefused {
  /** Contracts and code the transaction needs that are archived, in plain words. */
  readonly entries: readonly string[];
  /** Resource fee of the restore operation, in stroops, as simulated. */
  readonly restoreFee: string;
  constructor(entries: readonly string[], restoreFee: string) {
    super(
      `Part of what this call needs has been archived and must be restored first: ${entries.join(", ")}. Restoring costs about ${restoreFee} stroops.`,
      `restore needed: ${entries.join(", ")}`,
    );
    this.name = "RestoreNeeded";
    this.entries = entries;
    this.restoreFee = restoreFee;
  }
}

function describeArchived(keys: readonly xdr.LedgerKey[]): string[] {
  return keys.map((k) => {
    if (k.type === "contractCode") return `contract code ${toHex(k.contractCode.hash.value)}`;
    if (k.type === "contractData") {
      return `data of contract ${Address.fromScAddress(k.contractData.contract).toString()}`;
    }
    return `a ${k.type} entry`;
  });
}

const withMargin = (fee: bigint): bigint =>
  (fee * BigInt(100 + RESOURCE_FEE_MARGIN_PERCENT) + 99n) / 100n;

/** A budget raised by the margin, but never above the network's cap (and never below what was measured). */
const budgetWithMargin = (measured: number, cap: number): number =>
  Math.max(
    measured,
    Math.min(cap, Math.ceil((measured * (100 + RESOURCE_FEE_MARGIN_PERCENT)) / 100)),
  );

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
  /** The treasury's batch payout contracts, so a batch error code is named for what it is. */
  readonly batchContracts?: readonly string[];
  /**
   * Current records of classic accounts used as Delegated signers (G address to account). With a
   * record, a classic multisig delegate whose keys no longer reach its medium threshold is refused
   * here with the account's numbers; without one the enforcing simulation decides.
   */
  readonly delegateAccounts?: Readonly<Record<string, ClassicAccountInfo>>;
  /** Reads the code of the contracts the execution relies on; the default asks the network (remembered per node). */
  readonly readWasmHashes?: WasmHashReader;
  /** The policy contracts of the rules the proposal uses; the default reads the rules from the account. */
  readonly readRulePolicies?: (ruleIds: readonly number[]) => Promise<readonly string[]>;
}

/** The contracts an execution trusts: the account, the batch contracts it calls, the verifiers and the rules' policies. */
async function checkPinnedCode(
  server: rpc.Server,
  proposal: SmartProposal,
  contexts: readonly ContextSummary[],
  approvals: readonly Approval[],
  options: PrepareOptions,
): Promise<void> {
  const network = networkByName(proposal.network);
  const read = options.readWasmHashes ?? chainReader(server);
  const policies = await (options.readRulePolicies?.(proposal.ruleIds) ??
    policiesOfRules(
      server,
      network,
      TESTNET_POLICIES,
      proposal.account,
      proposal.ruleIds,
      options.payer,
    ));
  const targets: PinTarget[] = [
    { address: proposal.account, role: "account" },
    ...contexts
      .filter((c) => c.function === "batch_transfer" && c.contract !== proposal.account)
      .map((c): PinTarget => ({ address: c.contract, role: "batch" })),
    ...approvals.flatMap((a): PinTarget[] => {
      const signer = approvalSigner(a);
      return signer.kind === "external" ? [{ address: signer.verifier, role: "verifier" }] : [];
    }),
    ...policies.map((address): PinTarget => ({ address, role: "policy" })),
  ];
  await assertPinned(read, targets);
  const onChain = (await read([proposal.account]))[proposal.account];
  if (onChain !== undefined && onChain.toLowerCase() !== proposal.wasmHash.toLowerCase()) {
    throw new ExecutionRefused(
      "The treasury's code is not the code this proposal was made for: the account was upgraded after it was drafted. Draft the proposal again.",
      `proposal for ${proposal.wasmHash}, chain runs ${onChain}`,
    );
  }
}

/** Refuse a classic multisig delegate whose keys no longer reach its medium threshold. */
function checkDelegates(approvals: readonly Approval[], options: PrepareOptions): void {
  for (const a of approvals) {
    if (a.kind !== "delegated") continue;
    const record = options.delegateAccounts?.[a.address];
    const why = record ? classicDelegateShortfall(a, record) : undefined;
    if (why) throw new ExecutionRefused(`A delegated approval is no longer enough. ${why}`, why);
  }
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
  await checkPinnedCode(server, proposal, verified.contexts, approvals, options);
  checkDelegates(approvals, options);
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
  // An archived entry is named before any other failure: the failure is usually a consequence of it.
  const preamble = (
    sim as { restorePreamble?: { transactionData?: SorobanDataBuilder; minResourceFee: string } }
  ).restorePreamble;
  if (preamble?.transactionData) {
    const footprint = preamble.transactionData.build().resources.footprint;
    throw new RestoreNeeded(
      describeArchived([...footprint.readOnly, ...footprint.readWrite]),
      preamble.minResourceFee,
    );
  }
  if ("error" in sim) {
    const why = explainError(contractErrorFromEvents(sim.events) ?? sim.error, {
      batchContracts: options.batchContracts ?? [],
      accounts: [proposal.account],
    });
    throw new ExecutionRefused(why.message, sim.error);
  }
  // The enforcing simulation runs the token's code against the live chain: its transfers must still equal the decode.
  const expected = expectedTransfers(verified.contexts, proposal.account);
  const rec = reconcileTransfers(
    expected,
    transferEventsOf(sim.events as unknown as readonly EventLike[]),
    proposal.account,
  );
  if (!rec.ok) throw new ReconciliationFailed("execution", rec.mismatches);
  const bal = await checkSimulatedBalances(
    server,
    network.passphrase,
    sim,
    expected,
    proposal.account,
  );
  if (!bal.ok) throw new ReconciliationFailed("execution", bal.mismatches);
  const eventBytes = contractEventBytes(sim.events);
  if (eventBytes > EVENT_BYTES_LIMIT) {
    throw new ExecutionRefused(
      "This transaction would emit more event data than the network allows in one transaction. Split the payouts into smaller batches.",
      `${eventBytes} of ${EVENT_BYTES_LIMIT} event bytes`,
    );
  }
  const resourceFee = withMargin(BigInt(sim.minResourceFee));
  const measured = sim.transactionData.build().resources;
  const data = sim.transactionData
    .setResourceFee(resourceFee)
    .setResources(
      budgetWithMargin(measured.instructions, MAX_INSTRUCTIONS),
      budgetWithMargin(measured.diskReadBytes, MAX_READ_BYTES),
      budgetWithMargin(measured.writeBytes, MAX_WRITE_BYTES),
    )
    .build();
  const resources = measured;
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
    balances: { checked: bal.checked, eventsOnly: bal.eventsOnly, unavailable: bal.unavailable },
    transaction: make(await freshAccount(server, options.payer)),
    rebuild: make,
  });
}

/** The network did not accept the transaction, so nothing was sent and sending again is safe. */
export class SubmissionRefused extends Error {
  constructor(detail: string) {
    super(`Submission refused: ${detail}`);
    this.name = "SubmissionRefused";
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const TRY_AGAIN_ATTEMPTS = 4;

/**
 * Sign with the fee payer and submit. The prepared transaction is never changed: every attempt signs
 * a fresh copy. One retry on a stale sequence number, and a few on "try again later" (the network
 * did not take the transaction, so it is safe to send it again). If the network takes it but no
 * result shows up in time, throws TransactionUnknown: look the hash up before sending anything again.
 */
export async function submitExecution(
  server: rpc.Server,
  ready: ReadyToSubmit,
  payer: Keypair,
  /** Called with the transaction hash after signing and before sending, so it can be recorded first. */
  beforeSend?: (hash: string) => void | Promise<void>,
  timing: { retryDelayMs?: number; pollAttempts?: number; pollIntervalMs?: number } = {},
): Promise<TxOutcome> {
  if (!isReadyToSubmit(ready)) throw new Error("Only a prepared execution can be submitted");
  assertSigningAllowed(ready.network);
  if (payer.publicKey() !== ready.transaction.source) {
    throw new Error("The key that pays is not the account this transaction was prepared for");
  }
  const copy = (t: Transaction): Transaction =>
    TransactionBuilder.fromXDR(t.toXDR(), ready.network.passphrase) as Transaction;
  let tx = copy(ready.transaction);
  let staleRetried = false;
  for (let tries = 0; tries < TRY_AGAIN_ATTEMPTS + 1; tries++) {
    tx.sign(payer);
    await beforeSend?.(toHex(tx.hash()));
    const sent = await server.sendTransaction(tx);
    if (sent.status === "PENDING" || sent.status === "DUPLICATE") {
      return waitForTransaction(server, sent.hash, timing.pollAttempts, timing.pollIntervalMs);
    }
    if (sent.status === "TRY_AGAIN_LATER") {
      if (tries === TRY_AGAIN_ATTEMPTS) {
        throw new SubmissionRefused("the network asked to try again later and did not take it");
      }
      await sleep(timing.retryDelayMs ?? 2000);
      tx = copy(ready.transaction);
      continue;
    }
    const text = sent.errorResult?.toXDR("base64") ?? "";
    if (!staleRetried && sent.errorResult?.result.type === "txBadSeq") {
      staleRetried = true;
      tx = ready.withAccount(await freshAccount(server, ready.transaction.source));
      continue;
    }
    throw new SubmissionRefused(text || "unknown error");
  }
  throw new SubmissionRefused("the network did not take the transaction");
}
