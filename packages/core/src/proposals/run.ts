import type { Horizon, Keypair, rpc } from "@stellar/stellar-sdk";
import type { Approval } from "../accounts/approvals.js";
import {
  ExecutionRefused,
  prepareExecution,
  SubmissionRefused,
  submitExecution,
} from "../accounts/execute.js";
import { nonceConsumed } from "../accounts/nonce.js";
import { addressCredentials, parseAccountEntry } from "../accounts/proposal.js";
import type { PolicyDirectory } from "../accounts/rules.js";
import { toHex } from "../bytes.js";
import {
  type ClassicSignature,
  feeBump,
  mergeClassicSignatures,
  parseClassicProposal,
  sufficientSignatures,
} from "../classic/proposal.js";
import { transactionCategory } from "../classic/threshold.js";
import { assertSigningAllowed, type NetworkConfig } from "../network.js";
import { confirmChunk } from "../pool/confirm.js";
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
import { isClassicChunk, isSmartChunk, type Proposal } from "./model.js";
import { type Revalidation, revalidateProposal } from "./revalidate.js";
import { readClassicState, readSmartState } from "./state.js";

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

/** How long a sent smart transaction can still land: its own time bound (120 seconds) plus slack. */
const SMART_LANDING_SECONDS = 130;
/** A sent classic transaction can land until its time bound, plus slack. */
const CLASSIC_SLACK_SECONDS = 60;

export interface RunOptions {
  /**
   * Called with every new version of the proposal and awaited before the next step, so a caller that
   * stores it durably has the transaction hash on disk before anything is sent.
   */
  readonly onUpdate?: (p: Proposal) => void | Promise<void>;
  readonly now?: () => number;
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

export interface SmartRunParams {
  readonly server: rpc.Server;
  readonly network: NetworkConfig;
  readonly directory: PolicyDirectory;
  /** Funded key that pays the fee and submits. It does not have to be a signer. */
  readonly payer: Keypair;
  /** The treasury's batch payout contracts, so a batch error code is named for what it is. */
  readonly batchContracts?: readonly string[];
  /** With Horizon, a classic account used as a delegated signer is re-read so its threshold is rechecked. */
  readonly horizon?: Horizon.Server;
  /** Token units for amounts in messages; without them amounts show as base units. */
  readonly units?: Readonly<Record<string, { symbol?: string; decimals?: number }>>;
}

function stuckChunkMessage(p: Proposal): string {
  const consumed = p.chunks.find((c) => c.state === "consumed");
  if (consumed) {
    return `Chunk ${consumed.index + 1} was authorized on chain, but no transaction is verified as the one that ran it. Do not send it again: look at the treasury's history, and give the pool the transaction hash when you find it.`;
  }
  return "There is no chunk left to run, or one is still in flight";
}

/**
 * Run the next chunk of a smart proposal: read the live state, revalidate (leaving out any
 * approval that no longer counts), re-check the spending limit for every chunk still to run,
 * simulate with enforcement, record the transaction hash, send, and settle. Returns the updated
 * proposal; the original is never changed.
 *
 * A refusal before anything is sent (revalidation, simulation) changes nothing: the chunk is not
 * runnable right now and the reason is thrown. Only a sent transaction moves the chunk.
 */
export async function executeNextSmartChunk(
  p0: Proposal,
  run: SmartRunParams,
  opts: RunOptions = {},
): Promise<Proposal> {
  assertSigningAllowed(run.network);
  const clock = opts.now ?? nowSeconds;
  let p = p0;
  const publish = async (next: Proposal): Promise<void> => {
    p = next;
    await opts.onUpdate?.(p);
  };
  const chunk = nextChunk(p);
  if (!chunk) throw new TransitionRefused(stuckChunkMessage(p));
  const state = await readSmartState(
    run.server,
    run.network,
    p.treasury,
    run.payer.publicKey(),
    run.directory,
    {
      ...(run.units ? { units: run.units } : {}),
      ...(run.horizon ? { horizon: run.horizon } : {}),
    },
  );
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
    payer: run.payer.publicKey(),
    ...(run.batchContracts ? { batchContracts: run.batchContracts } : {}),
  });
  try {
    const out = await submitExecution(run.server, ready, run.payer, async (hash) => {
      const at = clock();
      const sent = { txHash: hash, at, validUntil: at + SMART_LANDING_SECONDS };
      const current = p.chunks[chunk.index];
      await publish(
        current?.state === "submitted"
          ? rehashChunk(p, chunk.index, sent)
          : beginChunk(p, chunk.index, sent),
      );
    });
    if (out.status === "SUCCESS") {
      await publish(
        settleChunk(p, chunk.index, { ok: true, txHash: out.hash, ledger: out.ledger }, clock()),
      );
    } else {
      await publish(
        settleChunk(
          p,
          chunk.index,
          { ok: false, reason: "The transaction failed on the network", txHash: out.hash },
          clock(),
        ),
      );
    }
  } catch (e) {
    // Refused before it entered the network: nothing landed, so the chunk can be tried again.
    if (e instanceof SubmissionRefused) {
      const sent = p.chunks[chunk.index];
      if (sent?.state === "submitted") await publish(releaseChunk(p, chunk.index, clock(), true));
    }
    // A TransactionUnknown leaves the chunk marked as sent on purpose: the transaction may still
    // land, so it is reconciled later by its hash and never sent again blindly.
    throw e;
  }
  return p;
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
  /** The transaction landed and failed; the chunk can be tried again. */
  | "failed"
  /** The transaction cannot land any more and left no trace; the chunk can be tried again. */
  | "released"
  /** Not on the chain yet and still able to land: ask again later. */
  | "waiting"
  /** Not on the chain, and the RPC no longer remembers the period it was sent in: look the hash up elsewhere. */
  | "unknown";

export interface Reconciled {
  readonly proposal: Proposal;
  readonly outcome: ReconcileOutcome;
  readonly detail?: string;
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
  switch (conf.state) {
    case "executed":
      return {
        proposal: settleChunk(
          p,
          index,
          { ok: true, txHash: chunk.txHash, ledger: conf.ledger },
          now,
        ),
        outcome: "executed",
      };
    case "failed":
      return {
        proposal: settleChunk(
          p,
          index,
          { ok: false, reason: conf.reason, txHash: chunk.txHash },
          now,
        ),
        outcome: "failed",
      };
    case "mismatch":
      return {
        proposal: releaseChunk(p, index, now, true),
        outcome: "released",
        detail: conf.reason,
      };
    case "pending": {
      if (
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
  }
}

export interface ClassicRunParams {
  readonly horizon: Horizon.Server;
  readonly network: NetworkConfig;
  /** Optional separate fee payer; its key signs only the fee wrapper. */
  readonly feePayer?: Keypair;
  readonly baseFee?: string;
}

/** Run the next chunk of a classic proposal. */
export async function executeNextClassicChunk(
  p0: Proposal,
  run: ClassicRunParams,
  opts: RunOptions = {},
): Promise<Proposal> {
  assertSigningAllowed(run.network);
  const clock = opts.now ?? nowSeconds;
  let p = p0;
  const publish = async (next: Proposal): Promise<void> => {
    p = next;
    await opts.onUpdate?.(p);
  };
  const chunk = nextChunk(p);
  if (!chunk) throw new TransitionRefused(stuckChunkMessage(p));
  const state = await readClassicState(run.horizon, p.treasury, clock());
  const rv = revalidateProposal(p, state);
  await publish(applyRevalidation(p, rv, clock()));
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
  const tx = mergeClassicSignatures(signable, needed);
  const toSend = run.feePayer
    ? feeBump(tx, run.feePayer, run.baseFee ?? "1000", run.network.passphrase)
    : tx;
  const at = clock();
  // The chunk's own hash is what is recorded, also when a fee bump wraps it: it is the hash every
  // signer approved and the one the chain reports as the inner transaction.
  const chunkHash = toHex(tx.hash());
  await publish(
    beginChunk(p, chunk.index, {
      txHash: chunkHash,
      at,
      validUntil: Math.max(signable.maxTime, at) + CLASSIC_SLACK_SECONDS,
    }),
  );
  try {
    const sent = await run.horizon.submitTransaction(toSend);
    await publish(
      settleChunk(p, chunk.index, { ok: true, txHash: chunkHash, ledger: sent.ledger }, clock()),
    );
  } catch (e) {
    const codes = (e as { response?: { data?: { extras?: { result_codes?: unknown } } } }).response
      ?.data?.extras?.result_codes;
    const reason = codes ? JSON.stringify(codes) : e instanceof Error ? e.message : String(e);
    // A rejection with result codes means the network looked at it and said no.
    if (codes) {
      await publish(
        settleChunk(
          p,
          chunk.index,
          { ok: false, reason: `Rejected by the network: ${reason}` },
          clock(),
        ),
      );
    }
    throw new Error(`Submission failed: ${reason}`);
  }
  return p;
}

/** The classic counterpart of reconcileSmartChunk. Horizon remembers every transaction, so there is no "unknown". */
export async function reconcileClassicChunk(
  horizon: Horizon.Server,
  network: NetworkConfig,
  p: Proposal,
  index: number,
  now: number = nowSeconds(),
): Promise<Reconciled> {
  const chunk = p.chunks[index];
  if (chunk?.state !== "submitted") return { proposal: p, outcome: "waiting" };
  const conf = await confirmChunk({ horizon }, network, chunk, chunk.txHash ?? "");
  switch (conf.state) {
    case "executed":
      return {
        proposal: settleChunk(
          p,
          index,
          { ok: true, txHash: chunk.txHash as string, ledger: conf.ledger },
          now,
        ),
        outcome: "executed",
      };
    case "failed":
      return {
        proposal: settleChunk(
          p,
          index,
          { ok: false, reason: conf.reason, txHash: chunk.txHash as string },
          now,
        ),
        outcome: "failed",
      };
    case "mismatch":
      return {
        proposal: releaseChunk(p, index, now, true),
        outcome: "released",
        detail: conf.reason,
      };
    case "pending":
      if (chunk.validUntil !== undefined && now > chunk.validUntil) {
        return { proposal: releaseChunk(p, index, now), outcome: "released" };
      }
      return { proposal: p, outcome: "waiting" };
  }
}
