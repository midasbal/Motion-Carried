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
import {
  freshAccount,
  inclusionFee,
  resultCodeOf,
  simulate,
  submissionRefusal,
  type TxOutcome,
  waitForTransaction,
} from "../chain.js";
import type { ClassicAccountInfo } from "../classic/threshold.js";
import { contractErrorFromEvents, explainError } from "../errors.js";
import { assertSigningAllowed, type NetworkConfig, networkByName } from "../network.js";
import { ExecutionRefused } from "../refused.js";
import { type SendPacing, SubmissionRefused } from "../send.js";
import { acceptSigned, asTxSigner, type TxSigner } from "../signer.js";
import {
  buildSorobanTransaction,
  isOversize,
  type SorobanSent,
  sendSignedSoroban,
  sendSoroban,
} from "../soroban-send.js";
import {
  type Approval,
  approvalSigner,
  assembleAuthEntries,
  classicDelegateShortfall,
} from "./approvals.js";
import { type BalanceCheckSummary, checkSimulatedBalances } from "./balances.js";
import { callsPolicySetter, setterRuleProblems } from "./decode-governance.js";
import { FALLBACK_EXECUTION_LIMITS, readExecutionLimits } from "./execution-limits.js";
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
import { type RuleView, readAccountRules } from "./rules.js";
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

/**
 * Ledgers an authorization must still have left when a transaction is prepared. The transaction is
 * valid for 120 seconds (24 ledgers at five seconds), and an authorization that lapses before it is
 * applied fails on the network after the fee is spent.
 */
export const EXPIRY_MARGIN_LEDGERS = 30;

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
export const EVENT_BYTES_LIMIT = FALLBACK_EXECUTION_LIMITS.eventBytes;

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

export { ExecutionRefused };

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
  /** Reads the treasury's rules as they are now; the default asks the account. Only read when the proposal calls a policy setter. */
  readonly readRules?: () => Promise<readonly RuleView[]>;
  /** How long the transaction stays valid once built, in seconds (default 120). A transaction signed elsewhere and pasted back needs longer. */
  readonly timeoutSeconds?: number;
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
  const read = options.readWasmHashes ?? chainReader(server, { fresh: true });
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

/**
 * A policy setter carries the rule it is for, and the policy trusts that struct. Drafted before the
 * rule changed, it names a rule the account no longer has, so the enforcing simulation would pass it
 * against a stale signer list. Compared here with the rules as they are now, for every call of the
 * authorized tree, on the way to being sent.
 */
async function checkSetterRules(
  server: rpc.Server,
  proposal: SmartProposal,
  contexts: readonly ContextSummary[],
  options: PrepareOptions,
): Promise<void> {
  if (!contexts.some(callsPolicySetter)) return;
  const rules =
    (await options.readRules?.()) ??
    (await readAccountRules(
      server,
      networkByName(proposal.network),
      TESTNET_POLICIES,
      proposal.account,
      options.payer,
    ));
  const problems = contexts.flatMap((c) => setterRuleProblems(c, rules));
  if (problems.length > 0) {
    throw new ExecutionRefused(
      `The rule inside this call is not the rule the treasury stores now: ${problems.join("; ")}. The policy would trust the old rule, so this call would be checked against something the treasury does not have. Draft the proposal again.`,
      problems.join("; "),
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
  const left = proposal.expiryLedger - latest;
  if (left < EXPIRY_MARGIN_LEDGERS) {
    throw new ExecutionRefused(
      `The approvals expire in ${left} ledger${left === 1 ? "" : "s"} (about ${left * 5} seconds), too soon to send safely: a transaction that is applied after they lapse fails and still costs its fee. Draft the proposal again.`,
      `expiry ledger ${proposal.expiryLedger}, current ${latest}, margin ${EXPIRY_MARGIN_LEDGERS}`,
    );
  }
  await checkPinnedCode(server, proposal, verified.contexts, approvals, options);
  await checkSetterRules(server, proposal, verified.contexts, options);
  checkDelegates(approvals, options);
  const auth = await assembleAuthEntries(proposal, approvals);
  const func = hostFunctionFor(proposal);
  const operation = Operation.invokeHostFunction({ func, auth });
  // The simulation only reads, so its transaction is a plain one with a bid that always fits.
  const probe = (account: Account): Transaction =>
    new TransactionBuilder(account, {
      fee: "10000000",
      networkPassphrase: network.passphrase,
    })
      .addOperation(operation)
      .setTimeout(options.timeoutSeconds ?? 120)
      .build();
  const sim = await simulate(server, probe(await freshAccount(server, options.payer)), {
    what: "This call",
    target: proposal.account,
    authMode: "enforce",
  });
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
  // The network's own limits, read now; the testnet values this was written with only when it cannot be read.
  const { limits } = await readExecutionLimits(server);
  const eventBytes = contractEventBytes(sim.events);
  if (eventBytes > limits.eventBytes) {
    throw new ExecutionRefused(
      "This transaction would emit more event data than the network allows in one transaction. Split the payouts into smaller batches.",
      `${eventBytes} of ${limits.eventBytes} event bytes`,
    );
  }
  const resourceFee = withMargin(BigInt(sim.minResourceFee));
  const measured = sim.transactionData.build().resources;
  const data = sim.transactionData
    .setResourceFee(resourceFee)
    .setResources(
      budgetWithMargin(measured.instructions, limits.instructions),
      budgetWithMargin(measured.diskReadBytes, limits.readBytes),
      budgetWithMargin(measured.writeBytes, limits.writeBytes),
    )
    .build();
  const resources = measured;
  // The builder adds the declared resource fee to the fee given, so this is the inclusion bid alone.
  const bid = await inclusionFee(server);
  const make = (account: Account): Transaction =>
    buildSorobanTransaction({
      account,
      passphrase: network.passphrase,
      operation,
      data,
      inclusionFee: bid,
      timeoutSeconds: options.timeoutSeconds ?? 120,
    });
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

export interface SubmitTiming {
  /** The pauses between the tries when the network says "try again later" (see `sendRetrying`). */
  readonly pacing?: SendPacing;
  readonly pollAttempts?: number;
  readonly pollIntervalMs?: number;
}

/** The network refused the transaction because its sequence number moved: it has to be built and signed again. */
interface Stale {
  readonly refusal: string;
}

/**
 * Send a signed transaction and wait for its result. "Try again later" is retried with the same
 * signed transaction (`sendRetrying`), a stale sequence number is reported to the caller as `STALE`,
 * and every other refusal throws. If the network takes it but no result shows up in time, throws
 * TransactionUnknown: look the hash up before sending anything again.
 */
async function sendSigned(
  server: rpc.Server,
  send: () => Promise<SorobanSent>,
  timing: SubmitTiming,
): Promise<TxOutcome | Stale> {
  const { sent, hash } = await send();
  if (sent.status === "PENDING" || sent.status === "DUPLICATE") {
    return waitForTransaction(server, hash, timing.pollAttempts, timing.pollIntervalMs);
  }
  const refusal = sent.errorResult ? submissionRefusal(sent.errorResult) : "unknown error";
  if (sent.errorResult && resultCodeOf(sent.errorResult) === "txBadSeq") return { refusal };
  throw new SubmissionRefused(refusal);
}

/**
 * Send a transaction the executor signed outside this program (a wallet, pasted text). `expected`
 * is the unsigned transaction that was exported: what comes back must be that transaction, signed
 * by its source (see `acceptSigned`), and is sent as it is. A sequence number that moved since it
 * was exported cannot be mended here, so it is refused in words.
 */
export async function submitSignedExecution(
  server: rpc.Server,
  network: NetworkConfig,
  expected: Transaction,
  signedXdr: string,
  beforeSend?: (hash: string) => void | Promise<void>,
  timing: SubmitTiming = {},
): Promise<TxOutcome> {
  assertSigningAllowed(network);
  const signed = acceptSigned(expected, signedXdr, expected.source, network.passphrase);
  if (isOversize(signed)) {
    throw new SubmissionRefused(
      "this transaction's fee is above what a single transaction can carry, so it has to be wrapped in a fee-bump signed by the account that pays, which a signature made outside this program cannot be. Send it from this program instead",
    );
  }
  const out = await sendSigned(
    server,
    () => sendSignedSoroban(server, signed, { beforeSend, pacing: timing.pacing }),
    timing,
  );
  if ("refusal" in out) {
    throw new SubmissionRefused(
      "the executor account's sequence number moved after the transaction was exported, so the network would not take it. Nothing was sent: export it again",
    );
  }
  return out;
}

/**
 * Sign with the fee payer and submit. The prepared transaction is never changed: a stale sequence
 * number gets one retry on a rebuilt copy, and "try again later" is retried with the same signed
 * bytes. If the network takes it but no result shows up in time, throws TransactionUnknown: look
 * the hash up before sending anything again.
 */
export async function submitExecution(
  server: rpc.Server,
  ready: ReadyToSubmit,
  payer: Keypair | TxSigner,
  /** Called with the transaction hash after signing and before sending, so it can be recorded first. */
  beforeSend?: (hash: string) => void | Promise<void>,
  timing: SubmitTiming = {},
): Promise<TxOutcome> {
  if (!isReadyToSubmit(ready)) throw new Error("Only a prepared execution can be submitted");
  assertSigningAllowed(ready.network);
  const signer = asTxSigner(payer);
  if (signer.publicKey !== ready.transaction.source) {
    throw new Error("The key that pays is not the account this transaction was prepared for");
  }
  let tx = ready.transaction;
  for (let rebuilt = 0; ; rebuilt++) {
    const out = await sendSigned(
      server,
      () =>
        sendSoroban(server, signer, tx, ready.network.passphrase, {
          beforeSend,
          pacing: timing.pacing,
        }),
      timing,
    );
    if (!("refusal" in out)) return out;
    if (rebuilt === 1) throw new SubmissionRefused(out.refusal);
    tx = ready.withAccount(await freshAccount(server, ready.transaction.source));
  }
}
