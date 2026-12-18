import type { Horizon, Keypair, rpc } from "@stellar/stellar-sdk";
import type { Approval } from "../accounts/approvals.js";
import { ExecutionRefused, prepareExecution, submitExecution } from "../accounts/execute.js";
import type { PolicyDirectory } from "../accounts/rules.js";
import { toHex } from "../bytes.js";
import { type ClassicSignature, feeBump, mergeClassicSignatures } from "../classic/proposal.js";
import { assertSigningAllowed, type NetworkConfig } from "../network.js";
import {
  applyRevalidation,
  beginChunk,
  nextChunk,
  releaseChunk,
  settleChunk,
  TransitionRefused,
} from "./lifecycle.js";
import { isClassicChunk, isSmartChunk, type Proposal } from "./model.js";
import { type Revalidation, revalidateProposal } from "./revalidate.js";
import { readClassicState, readSmartState } from "./state.js";

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

export interface RunOptions {
  /** Called with every new version of the proposal, before anything is sent when it matters. */
  readonly onUpdate?: (p: Proposal) => void;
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
  /** Token units for amounts in messages; without them amounts show as base units. */
  readonly units?: Readonly<Record<string, { symbol?: string; decimals?: number }>>;
}

/**
 * Run the next chunk of a smart proposal: read the live state, revalidate (leaving out any
 * approval that no longer counts), re-check the spending limit for every chunk still to run,
 * simulate with enforcement, record the transaction hash, send, and settle. Returns the updated
 * proposal; the original is never changed.
 */
export async function executeNextSmartChunk(
  p0: Proposal,
  run: SmartRunParams,
  opts: RunOptions = {},
): Promise<Proposal> {
  assertSigningAllowed(run.network);
  const clock = opts.now ?? nowSeconds;
  let p = p0;
  const publish = (next: Proposal): void => {
    p = next;
    opts.onUpdate?.(p);
  };
  const chunk = nextChunk(p);
  if (!chunk)
    throw new TransitionRefused("There is no chunk left to run, or one is still in flight");
  const state = await readSmartState(
    run.server,
    run.network,
    p.treasury,
    run.payer.publicKey(),
    run.directory,
    run.units ? { units: run.units } : {},
  );
  const rv = revalidateProposal(p, state);
  if (p.status !== "draft") publish(applyRevalidation(p, rv, clock()));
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
  let ready: Awaited<ReturnType<typeof prepareExecution>>;
  try {
    ready = await prepareExecution(run.server, signable, approvals, {
      payer: run.payer.publicKey(),
    });
  } catch (e) {
    if (e instanceof ExecutionRefused) {
      publish(settleChunk(p, chunk.index, { ok: false, reason: e.message }, clock()));
    }
    throw e;
  }
  try {
    const out = await submitExecution(run.server, ready, run.payer, (hash) => {
      const at = clock();
      publish(beginChunk(p, chunk.index, { txHash: hash, at, validUntil: at + 130 }));
    });
    if (out.status === "SUCCESS") {
      publish(
        settleChunk(p, chunk.index, { ok: true, txHash: out.hash, ledger: out.ledger }, clock()),
      );
    } else {
      publish(
        settleChunk(
          p,
          chunk.index,
          { ok: false, reason: "The transaction failed on the network", txHash: out.hash },
          clock(),
        ),
      );
    }
  } catch (e) {
    // Rejected before it entered the network: nothing landed, so the chunk can be tried again.
    if (e instanceof Error && e.message.startsWith("Submission refused")) {
      const sent = p.chunks[chunk.index];
      if (sent?.state === "submitted") {
        publish(releaseChunk(p, chunk.index, clock(), true));
      }
    }
    throw e;
  }
  return p;
}

/** Run chunks in order until one fails, is not runnable, or all are done. */
export async function executeSmartProposal(
  p0: Proposal,
  run: SmartRunParams,
  opts: RunOptions = {},
): Promise<Proposal> {
  let p = p0;
  const onUpdate = (next: Proposal): void => {
    p = next;
    opts.onUpdate?.(next);
  };
  while (nextChunk(p)) {
    try {
      p = await executeNextSmartChunk(p, run, { ...opts, onUpdate });
    } catch (e) {
      if (e instanceof ExecutionRefused || e instanceof ChunkNotRunnable) return p;
      throw e;
    }
    if (p.status === "executed") break;
  }
  return p;
}

/** Look a sent chunk up by its transaction hash and settle or release it. */
export async function reconcileSmartChunk(
  server: rpc.Server,
  p: Proposal,
  index: number,
  now: number = nowSeconds(),
): Promise<Proposal> {
  const chunk = p.chunks[index];
  if (chunk?.state !== "submitted" || !chunk.txHash) return p;
  const res = await server.getTransaction(chunk.txHash);
  if (res.status === "SUCCESS") {
    return settleChunk(p, index, { ok: true, txHash: chunk.txHash, ledger: res.ledger }, now);
  }
  if (res.status === "FAILED") {
    return settleChunk(
      p,
      index,
      { ok: false, reason: "The transaction failed on the network", txHash: chunk.txHash },
      now,
    );
  }
  return releaseChunk(p, index, now);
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
  const publish = (next: Proposal): void => {
    p = next;
    opts.onUpdate?.(p);
  };
  const chunk = nextChunk(p);
  if (!chunk)
    throw new TransitionRefused("There is no chunk left to run, or one is still in flight");
  const state = await readClassicState(run.horizon, p.treasury, clock());
  const rv = revalidateProposal(p, state);
  publish(applyRevalidation(p, rv, clock()));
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
  const tx = mergeClassicSignatures(signable, signatures);
  const toSend = run.feePayer
    ? feeBump(tx, run.feePayer, run.baseFee ?? "1000", run.network.passphrase)
    : tx;
  const at = clock();
  publish(
    beginChunk(p, chunk.index, {
      txHash: toHex(tx.hash()),
      at,
      validUntil: Math.max(signable.maxTime, at) + 60,
    }),
  );
  try {
    const sent = await run.horizon.submitTransaction(toSend);
    publish(
      settleChunk(p, chunk.index, { ok: true, txHash: sent.hash, ledger: sent.ledger }, clock()),
    );
  } catch (e) {
    const codes = (e as { response?: { data?: { extras?: { result_codes?: unknown } } } }).response
      ?.data?.extras?.result_codes;
    const reason = codes ? JSON.stringify(codes) : e instanceof Error ? e.message : String(e);
    // A rejection with result codes means the network looked at it and said no.
    if (codes) {
      publish(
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
