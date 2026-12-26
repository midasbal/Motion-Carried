import type { FeeBumpTransaction, Horizon, Keypair, rpc, Transaction } from "@stellar/stellar-sdk";
import type { Approval } from "../accounts/approvals.js";
import type { BalanceCheckSummary } from "../accounts/balances.js";
import {
  ExecutionRefused,
  prepareExecution,
  type ReadyToSubmit,
  submitExecution,
} from "../accounts/execute.js";
import { nonceConsumed } from "../accounts/nonce.js";
import { addressCredentials, parseAccountEntry } from "../accounts/proposal.js";
import type { PolicyDirectory } from "../accounts/rules.js";
import { toHex } from "../bytes.js";
import type { TxOutcome } from "../chain.js";
import { loadClassicAccount } from "../classic/account.js";
import { chooseMarketFee } from "../classic/fee.js";
import {
  buildFeeBump,
  type ClassicSignature,
  mergeClassicSignatures,
  parseClassicProposal,
  sufficientSignatures,
} from "../classic/proposal.js";
import { describeResultCodes, type ResultCodes } from "../classic/result.js";
import { transactionCategory } from "../classic/threshold.js";
import { assertSigningAllowed, assertSigningPassphrase, type NetworkConfig } from "../network.js";
import { type ChunkConfirmation, confirmChunk } from "../pool/confirm.js";
import { noteClassicLanded } from "../read-after-write.js";
import { NetworkBusy, type SendPacing, SubmissionRefused, submitRetrying } from "../send.js";
import { asTxSigner, signWith, type TxSigner } from "../signer.js";
import {
  applyRevalidation,
  beginChunk,
  markConsumed,
  nextChunk,
  rehashChunk,
  releaseChunk,
  settleChunk,
  TransitionRefused,
} from "./lifecycle.js";
import { type ChunkRecord, isClassicChunk, isSmartChunk, type Proposal } from "./model.js";
import { type Revalidation, revalidateProposal } from "./revalidate.js";
import { readClassicState, readSmartState } from "./state.js";

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

/** How long a sent smart transaction can still land: its own time bound (120 seconds) plus slack. */
const SMART_LANDING_SECONDS = 130;
/** The slack after a smart transaction's own time bound (130 less its 120 seconds). */
export const SMART_SLACK_SECONDS = 10;
/** A sent classic transaction can land until its time bound, plus slack. */
const CLASSIC_SLACK_SECONDS = 60;

export interface RunOptions {
  /**
   * Called with every new version of the proposal and awaited before the next step, so a caller that
   * stores the sent chunk durably (see `sentRecordOf`) has the transaction hash on disk before the
   * transaction is sent, and can settle it from the chain after a crash. That record is for
   * recovery; a second payment is prevented by the network (the authorization's nonce for a smart
   * chunk, the sequence number for a classic one), not by the record.
   */
  readonly onUpdate?: (p: Proposal) => void | Promise<void>;
  readonly now?: () => number;
  /** How long a built smart transaction stays valid, in seconds (default 120): one that is signed elsewhere and pasted back needs longer. */
  readonly timeoutSeconds?: number;
  /**
   * When a smart chunk sent now can no longer land, in seconds. Left out, it is the time of the send
   * plus the 130 seconds of a transaction built here; a transaction signed elsewhere (a wallet) lives
   * as long as the exported one does, so its own time bound plus slack is given.
   */
  readonly landsUntil?: number;
  /** Called once per smart chunk with the balance layer's result, before the chunk is sent. */
  readonly onBalances?: (chunk: number, balances: BalanceCheckSummary) => void;
  /** How a classic transaction that got no answer is looked up. Defaults to `DEFAULT_LOOKUP`. */
  readonly lookup?: LookupPacing;
  /** The pauses between sends of a transaction the network answered "try again later" (see `sendRetrying`). */
  readonly sendPacing?: SendPacing;
}

/**
 * How a sent classic transaction is looked up by its hash before its outcome is called unknown.
 * Horizon shows a transaction a ledger or two (about five seconds each) after it was sent.
 */
export interface LookupPacing {
  readonly attempts: number;
  readonly pauseMs: number;
  /** Waits between two looks. Defaults to a real timer. */
  readonly pause?: (ms: number) => Promise<void>;
}

/** Six looks three seconds apart: about fifteen seconds in all, never open ended. */
export const DEFAULT_LOOKUP: LookupPacing = { attempts: 6, pauseMs: 3000 };

/** Look a classic chunk's own transaction up on Horizon, a bounded number of times, until it is on the chain. */
export async function lookUpClassicChunk(
  horizon: Horizon.Server,
  network: NetworkConfig,
  chunk: ChunkRecord,
  txHash: string,
  pacing: LookupPacing = DEFAULT_LOOKUP,
): Promise<ChunkConfirmation> {
  const wait = pacing.pause ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let look = 1; ; look++) {
    const found = await confirmChunk({ horizon }, network, chunk, txHash);
    if (found.state !== "pending" || look >= pacing.attempts) return found;
    await wait(pacing.pauseMs);
  }
}

export class ChunkNotRunnable extends Error {
  readonly revalidation: Revalidation;
  constructor(message: string, revalidation: Revalidation) {
    super(message);
    this.name = "ChunkNotRunnable";
    this.revalidation = revalidation;
  }
}

function explainNotRunnable(rv: Revalidation, index: number): string {
  const c = rv.chunks[index];
  const blocks = [...(c?.findings ?? []), ...rv.findings].filter((f) => f.severity === "block");
  if (blocks.length > 0) return blocks.map((f) => f.message).join(" ");
  const unmet = (c?.rules ?? []).filter((r) => !r.met);
  if (unmet.length > 0) {
    return unmet
      .map((r) => `${r.label} has ${r.counted} of ${r.required ?? "?"} approvals that count`)
      .join("; ");
  }
  return "The chunk cannot run right now.";
}

/** What a smart chunk is read, checked and prepared with: the chain readers and the treasury's contracts. */
export interface SmartContext {
  readonly server: rpc.Server;
  readonly network: NetworkConfig;
  readonly directory: PolicyDirectory;
  /** The treasury's batch payout contracts, so a batch error code is named for what it is. */
  readonly batchContracts?: readonly string[];
  /** With Horizon, a classic account used as a delegated signer is re-read so its threshold is rechecked. */
  readonly horizon?: Horizon.Server;
  /** Token units for amounts in messages; without them amounts show as base units. */
  readonly units?: Readonly<Record<string, { symbol?: string; decimals?: number }>>;
}

export interface SmartRunParams extends SmartContext {
  /** Funded key (or signer) that pays the fee and submits. It does not have to be a signer of the treasury. */
  readonly payer: Keypair | TxSigner;
}

function stuckChunkMessage(p: Proposal): string {
  const consumed = p.chunks.find((c) => c.state === "consumed");
  if (consumed) {
    return `Chunk ${consumed.index + 1} was authorized on chain, but no transaction is verified as the one that ran it. Do not send it again: look at the treasury's history, and give the pool the transaction hash when you find it.`;
  }
  return "There is no chunk left to run, or one is still in flight";
}

/** A smart chunk that was revalidated against the chain and prepared: its transaction is ready for the payer's signature. */
export interface PlannedSmartChunk {
  /** The proposal after the revalidation was applied. */
  readonly proposal: Proposal;
  readonly chunk: number;
  readonly ready: ReadyToSubmit;
}

/**
 * The part of running a smart chunk that sends nothing: read the live state, revalidate (leaving
 * out any approval that no longer counts), re-check that the authorization is unused, and simulate
 * with enforcement. A refusal changes nothing: the chunk is not runnable right now and the reason
 * is thrown.
 */
export async function planSmartChunk(
  p0: Proposal,
  run: SmartContext,
  payer: string,
  opts: RunOptions = {},
): Promise<PlannedSmartChunk> {
  assertSigningAllowed(run.network);
  const clock = opts.now ?? nowSeconds;
  let p = p0;
  const publish = async (next: Proposal): Promise<void> => {
    p = next;
    await opts.onUpdate?.(p);
  };
  const chunk = nextChunk(p);
  if (!chunk) throw new TransitionRefused(stuckChunkMessage(p));
  const state = await readSmartState(run.server, run.network, p.treasury, payer, run.directory, {
    ...(run.units ? { units: run.units } : {}),
    ...(run.horizon ? { horizon: run.horizon } : {}),
  });
  const rv = revalidateProposal(p, state);
  if (p.status !== "draft") await publish(applyRevalidation(p, rv, clock()));
  const standing = rv.chunks[chunk.index];
  const runnable =
    standing !== undefined &&
    !standing.findings.some((f) => f.severity === "block") &&
    standing.rules.every((r) => r.met) &&
    !rv.held;
  if (!runnable) throw new ChunkNotRunnable(explainNotRunnable(rv, chunk.index), rv);
  const approvals: Approval[] = (standing?.usable ?? []).map((i) => {
    const rec = p.approvals[i];
    if (rec?.data.scheme !== "smart") throw new Error("Unexpected approval record");
    return rec.data.approval;
  });
  const signable = chunk.signable;
  if (!isSmartChunk(signable)) throw new Error("Not a smart chunk");
  // An authorization that was already used means someone else ran this chunk: sending it again
  // would only burn a fee, and the money may already have moved.
  const entry = addressCredentials(parseAccountEntry(signable));
  if (entry && (await nonceConsumed(run.server, signable.account, entry.nonce.toString()))) {
    await publish(markConsumed(p, chunk.index, clock()));
    throw new TransitionRefused(stuckChunkMessage(p));
  }
  const ready = await prepareExecution(run.server, signable, approvals, {
    payer,
    ...(run.batchContracts ? { batchContracts: run.batchContracts } : {}),
    // The classic accounts behind delegated signers, read just now, so their thresholds are checked
    // before the transaction is built and not only by the enforcing simulation.
    ...(state.delegateAccounts ? { delegateAccounts: state.delegateAccounts } : {}),
    ...(opts.timeoutSeconds ? { timeoutSeconds: opts.timeoutSeconds } : {}),
  });
  return { proposal: p, chunk: chunk.index, ready };
}

/**
 * Record the transaction hash, send, and settle a planned smart chunk. `send` signs and sends the
 * prepared transaction (by a key, a wallet or pasted text) and calls the function it is given with
 * the hash after signing and before sending, so the hash is recorded first. Returns the updated
 * proposal; the original is never changed.
 */
export async function sendSmartChunk(
  planned: PlannedSmartChunk,
  send: (beforeSend: (hash: string) => Promise<void>) => Promise<TxOutcome>,
  opts: RunOptions = {},
): Promise<Proposal> {
  const clock = opts.now ?? nowSeconds;
  let p = planned.proposal;
  const index = planned.chunk;
  const publish = async (next: Proposal): Promise<void> => {
    p = next;
    await opts.onUpdate?.(p);
  };
  opts.onBalances?.(index, planned.ready.balances);
  try {
    const out = await send(async (hash) => {
      const at = clock();
      const sent = {
        txHash: hash,
        at,
        validUntil: Math.max(opts.landsUntil ?? 0, at + SMART_LANDING_SECONDS),
      };
      const current = p.chunks[index];
      await publish(
        current?.state === "submitted" ? rehashChunk(p, index, sent) : beginChunk(p, index, sent),
      );
    });
    if (out.status === "SUCCESS") {
      await publish(
        settleChunk(p, index, { ok: true, txHash: out.hash, ledger: out.ledger }, clock()),
      );
    } else {
      await publish(
        settleChunk(
          p,
          index,
          { ok: false, reason: "The transaction failed on the network", txHash: out.hash },
          clock(),
        ),
      );
    }
  } catch (e) {
    // Refused before it entered the network: nothing landed, so the chunk can be tried again.
    if (e instanceof SubmissionRefused) {
      const sent = p.chunks[index];
      if (sent?.state === "submitted") await publish(releaseChunk(p, index, clock(), true));
    }
    // A TransactionUnknown leaves the chunk marked as sent on purpose: the transaction may still
    // land, so it is settled later from the chain by its recorded hash (reconcileSent) before
    // anything is sent again. Sending it again could not pay twice, because the authorization's
    // nonce is spent once, but it would waste a fee.
    throw e;
  }
  return p;
}

/**
 * Run the next chunk of a smart proposal: plan it (`planSmartChunk`), then sign with the payer,
 * record the transaction hash, send, and settle. Returns the updated proposal; the original is
 * never changed. Only a sent transaction moves the chunk.
 */
export async function executeNextSmartChunk(
  p0: Proposal,
  run: SmartRunParams,
  opts: RunOptions = {},
): Promise<Proposal> {
  const payer = asTxSigner(run.payer);
  const planned = await planSmartChunk(p0, run, payer.publicKey, opts);
  return sendSmartChunk(
    planned,
    (beforeSend) =>
      submitExecution(run.server, planned.ready, payer, beforeSend, {
        ...(opts.sendPacing ? { pacing: opts.sendPacing } : {}),
      }),
    opts,
  );
}

/** Run chunks in order until one is not runnable, one fails, or all are done. */
export async function executeSmartProposal(
  p0: Proposal,
  run: SmartRunParams,
  opts: RunOptions = {},
): Promise<Proposal> {
  let p = p0;
  const onUpdate = async (next: Proposal): Promise<void> => {
    p = next;
    await opts.onUpdate?.(next);
  };
  while (nextChunk(p)) {
    try {
      p = await executeNextSmartChunk(p, run, { ...opts, onUpdate });
    } catch (e) {
      if (
        e instanceof ExecutionRefused ||
        e instanceof ChunkNotRunnable ||
        e instanceof TransitionRefused
      )
        return p;
      throw e;
    }
    const last = p.chunks.find((c) => c.state === "failed");
    if (p.status === "executed" || last) break;
  }
  return p;
}

export type ReconcileOutcome =
  /** The chain shows the chunk's transaction succeeded and carries the chunk's authorization. */
  | "executed"
  /** The transaction landed and failed. A smart chunk can be tried again; a classic one has used its sequence number. */
  | "failed"
  /** The transaction cannot land any more and left no trace; the chunk can be tried again. */
  | "released"
  /** Not on the chain yet and still able to land: ask again later. */
  | "waiting"
  /**
   * Nothing can be concluded: the RPC no longer remembers the period it was sent in, or the
   * transaction is on the chain but its result could not be read. Look the hash up elsewhere.
   */
  | "unknown";

export interface Reconciled {
  readonly proposal: Proposal;
  readonly outcome: ReconcileOutcome;
  readonly detail?: string;
}

/**
 * Settle or release a chunk from what `confirmChunk` found. A transaction that is on the chain but
 * could not be read is never released: nothing can be concluded from it.
 */
function settleFromConfirmation(
  p: Proposal,
  index: number,
  txHash: string,
  conf: ChunkConfirmation,
  now: number,
): Reconciled | undefined {
  switch (conf.state) {
    case "executed":
      return {
        proposal: settleChunk(p, index, { ok: true, txHash, ledger: conf.ledger }, now),
        outcome: "executed",
      };
    case "failed":
      return {
        proposal: settleChunk(p, index, { ok: false, reason: conf.reason, txHash }, now),
        outcome: "failed",
      };
    case "mismatch":
      if (conf.unreadable) return { proposal: p, outcome: "unknown", detail: conf.reason };
      return {
        proposal: releaseChunk(p, index, now, true),
        outcome: "released",
        detail: conf.reason,
      };
    case "pending":
      return undefined;
  }
}

/**
 * Look a sent chunk up by its transaction hash and settle or release it. Everything is decided from the
 * chain through `confirmChunk`, so a hash that is not this chunk's transaction settles nothing.
 */
export async function reconcileSmartChunk(
  server: rpc.Server,
  network: NetworkConfig,
  p: Proposal,
  index: number,
  now: number = nowSeconds(),
): Promise<Reconciled> {
  const chunk = p.chunks[index];
  if (chunk?.state !== "submitted" || !chunk.txHash) return { proposal: p, outcome: "waiting" };
  const conf = await confirmChunk({ rpc: server }, network, chunk, chunk.txHash);
  const settled = settleFromConfirmation(p, index, chunk.txHash, conf, now);
  if (settled) return settled;
  if (
    conf.state === "pending" &&
    conf.oldestLedgerCloseTime !== undefined &&
    chunk.submittedAt !== undefined &&
    chunk.submittedAt < conf.oldestLedgerCloseTime
  ) {
    return {
      proposal: p,
      outcome: "unknown",
      detail:
        "The network no longer remembers the period this was sent in. Look the transaction up in an explorer and give the pool its hash.",
    };
  }
  if (chunk.validUntil !== undefined && now > chunk.validUntil) {
    return { proposal: releaseChunk(p, index, now), outcome: "released" };
  }
  return { proposal: p, outcome: "waiting" };
}

export interface ClassicContext {
  readonly horizon: Horizon.Server;
  readonly network: NetworkConfig;
  /** Stroops per operation the fee-bump offers. Without it the network's recent fees decide (see chooseMarketFee). */
  readonly baseFee?: string;
}

export interface ClassicRunParams extends ClassicContext {
  /**
   * The account that pays the fee: the signed transaction is sent inside a fee-bump this account
   * signs (and nothing else). Without it the transaction is sent as it is signed and the treasury
   * pays its own inner fee, the one the signers approved.
   */
  readonly feePayer?: Keypair | TxSigner;
}

/** The next classic chunk, revalidated against the chain and merged with the signatures that count. */
export interface PlannedClassicChunk {
  /** The proposal after the revalidation was applied. */
  readonly proposal: Proposal;
  readonly chunk: ChunkRecord;
  /** The chunk's own signed transaction. Its hash is what is recorded and what the chain reports as the inner transaction. */
  readonly transaction: Transaction;
  readonly hash: string;
}

/**
 * The part of running a classic chunk that sends nothing: read the account, revalidate, and merge
 * the signatures that count into the chunk's transaction. A chunk that cannot run is thrown as
 * `ChunkNotRunnable`.
 */
export async function planClassicChunk(
  p0: Proposal,
  run: ClassicContext,
  opts: RunOptions = {},
): Promise<PlannedClassicChunk> {
  assertSigningAllowed(run.network);
  const clock = opts.now ?? nowSeconds;
  const chunk = nextChunk(p0);
  if (!chunk) throw new TransitionRefused(stuckChunkMessage(p0));
  const state = await readClassicState(run.horizon, p0.treasury, clock());
  const rv = revalidateProposal(p0, state);
  const p = applyRevalidation(p0, rv, clock());
  await opts.onUpdate?.(p);
  const standing = rv.chunks[chunk.index];
  const runnable =
    standing !== undefined &&
    !standing.findings.some((f) => f.severity === "block") &&
    standing.rules.every((r) => r.met) &&
    !standing.waitingForEarlier;
  if (!runnable) throw new ChunkNotRunnable(explainNotRunnable(rv, chunk.index), rv);
  const signable = chunk.signable;
  if (!isClassicChunk(signable)) throw new Error("Not a classic chunk");
  const signatures: ClassicSignature[] = (standing?.usable ?? []).map((i) => {
    const rec = p.approvals[i];
    if (rec?.data.scheme !== "classic") throw new Error("Unexpected approval record");
    return rec.data.signature;
  });
  const needed = sufficientSignatures(
    signatures,
    (key) => state.account.signers.find((x) => x.key === key)?.weight ?? 0,
    state.account.thresholds[transactionCategory(parseClassicProposal(signable))],
  );
  const transaction = mergeClassicSignatures(signable, needed);
  return { proposal: p, chunk, transaction, hash: toHex(transaction.hash()) };
}

/**
 * The unsigned fee-bump around a planned chunk, offered at today's market rate and never below
 * what the inner transaction already offers.
 */
export async function feeBumpOf(
  planned: PlannedClassicChunk,
  feeSource: string,
  run: ClassicContext,
): Promise<FeeBumpTransaction> {
  const tx = planned.transaction;
  const innerRate = Math.ceil(Number(tx.fee) / Math.max(1, tx.operations.length));
  const chosen = await chooseMarketFee(run.horizon, run.baseFee);
  return buildFeeBump(
    tx,
    feeSource,
    String(Math.max(innerRate, Number(chosen.baseFee))),
    run.network.passphrase,
  );
}

/**
 * Record the chunk as sent, submit it and settle it from the answer. The chunk's own hash is what is
 * recorded, also when a fee-bump wraps it: it is the hash every signer approved. "Busy" answers are
 * retried; every other failure is looked up on the chain before anything is concluded.
 */
export async function sendClassicChunk(
  planned: PlannedClassicChunk,
  toSend: Transaction | FeeBumpTransaction,
  run: ClassicContext,
  opts: RunOptions = {},
): Promise<Proposal> {
  assertSigningPassphrase(toSend.networkPassphrase);
  const clock = opts.now ?? nowSeconds;
  let p = planned.proposal;
  const { chunk, hash: chunkHash } = planned;
  const publish = async (next: Proposal): Promise<void> => {
    p = next;
    await opts.onUpdate?.(p);
  };
  const signable = chunk.signable;
  if (!isClassicChunk(signable)) throw new Error("Not a classic chunk");
  const at = clock();
  await publish(
    beginChunk(p, chunk.index, {
      txHash: chunkHash,
      at,
      validUntil: Math.max(signable.maxTime, at) + CLASSIC_SLACK_SECONDS,
    }),
  );
  try {
    const sent = await submitRetrying(run.horizon, toSend, opts.sendPacing);
    // What is settled is the transaction this program sent, never one the server names: an answer
    // under another hash is looked up on the chain like an answer that never came.
    const sentHash = toHex(toSend.hash());
    if (typeof sent.hash === "string" && sent.hash.toLowerCase() !== sentHash) {
      throw new SubmissionRefused(
        `Horizon answered with the transaction hash ${sent.hash}, not the hash this program computed for what it sent (${sentHash}); nothing in that answer is trusted, so the chain is asked about ${chunkHash} before anything is concluded`,
      );
    }
    await publish(
      settleChunk(p, chunk.index, { ok: true, txHash: chunkHash, ledger: sent.ledger }, clock()),
    );
  } catch (e) {
    const outcome = classifyClassicSubmitError(e);
    if (outcome.kind === "landed-failed") {
      // The transaction was in a ledger and failed. Its sequence number is used, so it can never be
      // sent again; revalidation will end the proposal as sequence-moved.
      await publish(
        settleChunk(
          p,
          chunk.index,
          { ok: false, reason: `Landed and failed: ${outcome.reason}`, txHash: chunkHash },
          clock(),
        ),
      );
      throw new Error(
        `The transaction was included in a ledger and failed (${outcome.reason}). Its sequence number is used, so it cannot be sent again: draft a new proposal.`,
      );
    }
    // Whatever the answer was, the chain decides: another operator may have run this very transaction
    // (a bad sequence number from the fee-bump's inner transaction says so), and a lost answer says
    // nothing. A refusal is looked up once; an answer that never came, a bounded number of times.
    const pacing =
      outcome.kind === "rejected"
        ? { ...DEFAULT_LOOKUP, attempts: 1 }
        : (opts.lookup ?? DEFAULT_LOOKUP);
    const found = await lookUpClassicChunk(
      run.horizon,
      run.network,
      chunk,
      chunkHash,
      pacing,
    ).catch((): ChunkConfirmation => ({ state: "pending" }));
    if (found.state === "executed") noteClassicLanded(run.horizon, toSend, found.ledger);
    const settled = settleFromConfirmation(p, chunk.index, chunkHash, found, clock());
    if (settled) {
      await publish(settled.proposal);
      if (settled.outcome === "executed") return p;
      throw new Error(
        found.state === "failed"
          ? `The transaction was included in a ledger and failed (${found.reason}). Its sequence number is used, so it cannot be sent again: draft a new proposal.`
          : `The chain shows something else under this transaction's hash: ${settled.detail ?? "it is not this chunk's transaction"}. Nothing was settled.`,
      );
    }
    if (outcome.kind === "rejected") {
      // The network looked at it and refused it before any ledger: nothing landed and nothing is spent.
      await publish(releaseChunk(p, chunk.index, clock(), true));
      throw new Error(rejectedMessage(outcome));
    }
    // No answer and nothing on the chain yet: the transaction may still land. It stays marked as sent
    // and the next run looks its hash up again before it sends anything.
    throw new Error(
      `Submission got no answer (${outcome.reason}) and the chain does not show transaction ${chunkHash} yet. Its outcome is unknown. Run the command again: it looks this hash up first and sends the same signed transaction again only while the account's sequence number has not reached it, so it cannot pay twice.`,
    );
  }
  return p;
}

/** Run the next chunk of a classic proposal: plan it, wrap it in a fee-bump signed by the fee payer when there is one, and send it. */
export async function executeNextClassicChunk(
  p0: Proposal,
  run: ClassicRunParams,
  opts: RunOptions = {},
): Promise<Proposal> {
  const planned = await planClassicChunk(p0, run, opts);
  let toSend: Transaction | FeeBumpTransaction = planned.transaction;
  if (run.feePayer) {
    const payer = asTxSigner(run.feePayer);
    toSend = await signWith(
      payer,
      await feeBumpOf(planned, payer.publicKey, run),
      run.network.passphrase,
    );
  }
  return sendClassicChunk(planned, toSend, run, opts);
}

/** What a refusal before any ledger means for the operator, in plain words. */
function rejectedMessage(outcome: { readonly reason: string; readonly code?: string }): string {
  if (outcome.code === "busy") return outcome.reason;
  const refused = `The network refused the transaction before it entered a ledger (${outcome.reason})`;
  if (outcome.code === "tx_bad_seq") {
    return `${refused}. The account's sequence number was used by another transaction, and that one is not this chunk's: this proposal can no longer run. Check carried slots and the pool for what took the number before drafting the payout again.`;
  }
  if (outcome.code === "tx_insufficient_fee") {
    return `${refused}. The fee offered is below what the network asks now, or a copy of this transaction is already waiting at its signed fee and a replacement has to pay a good deal more. Nothing was spent: run the command again with a higher --fee.`;
  }
  return `${refused}. Nothing was spent. Run the command again: the chunk is checked against the chain first and is sent only if it can still run.`;
}

/** The result codes Horizon puts on a rejected or failed submission, if any. */
const resultCodes = (e: unknown): ResultCodes | undefined =>
  (e as { response?: { data?: { extras?: { result_codes?: ResultCodes } } } }).response?.data
    ?.extras?.result_codes;

/**
 * Tell a classic submission error apart: a transaction that landed and failed, one the network
 * refused before any ledger (bad sequence, too late, fee too low, bad signatures), or no answer at
 * all. A fee-bump answers `tx_fee_bump_inner_failed` for both of the first two, so the inner
 * transaction's own code decides; when it is missing nothing can be told and the answer counts as none.
 */
export function classifyClassicSubmitError(e: unknown): {
  readonly kind: "landed-failed" | "rejected" | "no-answer";
  readonly reason: string;
  /** The code that decided: the inner transaction's under a fee-bump, or "busy" when the network never took it. */
  readonly code?: string;
} {
  if (e instanceof NetworkBusy) return { kind: "rejected", reason: e.message, code: "busy" };
  const codes = resultCodes(e);
  if (!codes) return { kind: "no-answer", reason: e instanceof Error ? e.message : String(e) };
  const reason = describeResultCodes(codes);
  const code =
    codes.transaction === "tx_fee_bump_inner_failed" ? codes.inner_transaction : codes.transaction;
  if (code === undefined) return { kind: "no-answer", reason };
  return { kind: code === "tx_failed" ? "landed-failed" : "rejected", reason, code };
}

/**
 * The classic counterpart of reconcileSmartChunk. The chunk's own hash is looked up a bounded number
 * of times. A transaction that is not on the chain after that has either lost its sequence number to
 * another transaction (nothing can be concluded: the hash is shown) or never landed, and the same signed
 * transaction can then be sent again, because the sequence number is spent once.
 */
export async function reconcileClassicChunk(
  horizon: Horizon.Server,
  network: NetworkConfig,
  p: Proposal,
  index: number,
  now: number = nowSeconds(),
  pacing: LookupPacing = DEFAULT_LOOKUP,
): Promise<Reconciled> {
  const chunk = p.chunks[index];
  if (chunk?.state !== "submitted" || !chunk.txHash) return { proposal: p, outcome: "waiting" };
  const conf = await lookUpClassicChunk(horizon, network, chunk, chunk.txHash, pacing);
  const settled = settleFromConfirmation(p, index, chunk.txHash, conf, now);
  if (settled) return settled;
  if (chunk.validUntil !== undefined && now > chunk.validUntil) {
    return { proposal: releaseChunk(p, index, now), outcome: "released" };
  }
  const signable = chunk.signable;
  if (!isClassicChunk(signable)) return { proposal: p, outcome: "waiting" };
  const account = await loadClassicAccount(horizon, p.treasury);
  if (BigInt(account.sequence) >= BigInt(signable.sequence)) {
    return {
      proposal: p,
      outcome: "unknown",
      detail: `The account's sequence number has reached this transaction's, but the chain shows no transaction ${chunk.txHash}: another transaction took the number, or Horizon has not recorded this one yet. Look the hash up in an explorer.`,
    };
  }
  return {
    proposal: releaseChunk(p, index, now, true),
    outcome: "released",
    detail: `Transaction ${chunk.txHash} is not on the chain and the account has not reached its sequence number, so it did not land. The same signed transaction is sent again; it can land only once.`,
  };
}
