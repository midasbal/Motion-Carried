import {
  FeeBumpTransaction,
  Transaction,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import type { BalanceCheckSummary } from "../accounts/balances.js";
import { type ExecutionCost, submitSignedExecution } from "../accounts/execute.js";
import { toHex } from "../bytes.js";
import type { NetworkConfig } from "../network.js";
import { ExecutionRefused } from "../refused.js";
import { acceptSigned } from "../signer.js";
import { feePayerProblem } from "./fee-payer.js";
import type { Proposal } from "./model.js";
import {
  type ClassicContext,
  feeBumpOf,
  planClassicChunk,
  planSmartChunk,
  type RunOptions,
  SMART_SLACK_SECONDS,
  type SmartContext,
  sendClassicChunk,
  sendSmartChunk,
} from "./run.js";

/**
 * Running a proposal when the account that pays signs somewhere this program cannot reach (any
 * wallet, another device): the transaction is exported as text, signed there, and the signed text
 * is pasted back. Nothing is trusted on the way: `finish...` plans the chunk again from the chain
 * (the same revalidation and checks as running it directly), refuses text that is not exactly the
 * exported transaction signed by the expected account, and only then sends.
 */

const changed = (what: string): ExecutionRefused =>
  new ExecutionRefused(
    `${what} Nothing was sent: export the transaction again.`,
    "the exported transaction no longer matches the chain",
  );

// ---------------------------------------------------------------- classic

/** A fee-bump around the next classic chunk, unsigned, for the account that pays to sign. */
export interface PreparedClassicExecution {
  readonly unsignedFeeBumpXdr: string;
  /** Hash of the chunk's own signed transaction inside the bump: the one every signer approved. */
  readonly innerHash: string;
  /** The account that must sign the bump and pays its fee. */
  readonly feeSource: string;
  /** The most the bump can charge, in stroops: the account must hold it above its reserve. */
  readonly bid: string;
  readonly chunk: number;
  readonly networkPassphrase: string;
}

/**
 * Plan the next classic chunk and wrap it in an unsigned fee-bump for `feeSource`. Refused, before
 * anything is exported, when that account is missing, cannot sign for itself or cannot cover the
 * largest bid.
 */
export async function prepareClassicExecution(
  p: Proposal,
  run: ClassicContext,
  feeSource: string,
  opts: RunOptions = {},
): Promise<PreparedClassicExecution> {
  const problem = await feePayerProblem(run.horizon, run.network, p, feeSource, run.baseFee);
  if (problem) throw new ExecutionRefused(problem, "the fee payer cannot pay");
  const planned = await planClassicChunk(p, run, opts);
  const bump = await feeBumpOf(planned, feeSource, run);
  return {
    unsignedFeeBumpXdr: bump.toXDR(),
    innerHash: planned.hash,
    feeSource,
    bid: bump.fee,
    chunk: planned.chunk.index,
    networkPassphrase: run.network.passphrase,
  };
}

/**
 * Take in the signed fee-bump and send it. The chunk is planned again first: it must still be the
 * same chunk with the same signed inner transaction, and the pasted text must be the exported
 * bump of it, signed by its fee source. Returns the updated proposal, like `executeNextClassicChunk`.
 */
export async function finishClassicExecution(
  p: Proposal,
  prepared: PreparedClassicExecution,
  signedXdr: string,
  run: ClassicContext,
  opts: RunOptions = {},
): Promise<Proposal> {
  const passphrase = run.network.passphrase;
  const exported = TransactionBuilder.fromXDR(prepared.unsignedFeeBumpXdr, passphrase);
  if (
    prepared.networkPassphrase !== passphrase ||
    !(exported instanceof FeeBumpTransaction) ||
    exported.feeSource !== prepared.feeSource ||
    toHex(exported.innerTransaction.hash()) !== prepared.innerHash
  ) {
    throw new ExecutionRefused(
      "The exported transaction is not a fee-bump of the chunk it says, for this network. Export it again.",
      "prepared execution is inconsistent",
    );
  }
  const planned = await planClassicChunk(p, run, opts);
  if (
    planned.chunk.index !== prepared.chunk ||
    planned.transaction.toXDR() !== exported.innerTransaction.toXDR()
  ) {
    throw changed(
      "The chunk or the signatures that count for it are not the same as when the transaction was exported.",
    );
  }
  const signed = acceptSigned(exported, signedXdr, prepared.feeSource, passphrase);
  return sendClassicChunk(planned, signed, run, opts);
}

// ---------------------------------------------------------------- smart

/** The next smart chunk's transaction, unsigned, for the account that pays to sign. */
export interface PreparedSmartExecution {
  readonly unsignedXdr: string;
  readonly hash: string;
  /** The account that must sign it and pays the fee. */
  readonly source: string;
  readonly chunk: number;
  /** Unix seconds after which the network no longer takes it (it is valid for about fifteen minutes). */
  readonly validUntil: number;
  readonly networkPassphrase: string;
  /** What the enforcing simulation measured and what the balance layer did, to show beside it. */
  readonly cost: ExecutionCost;
  readonly balances: BalanceCheckSummary;
}

const SECOND = 1000;

/**
 * Plan the next smart chunk (revalidation, enforcing simulation, every check the direct run makes)
 * and export its transaction with `payer` as the source, unsigned.
 */
export async function prepareSmartExecution(
  p: Proposal,
  run: SmartContext,
  payer: string,
  opts: RunOptions = {},
): Promise<PreparedSmartExecution> {
  const planned = await planSmartChunk(p, run, payer, {
    ...opts,
    timeoutSeconds: opts.timeoutSeconds ?? PASTE_LIFETIME_SECONDS,
  });
  const tx = planned.ready.transaction;
  return {
    unsignedXdr: tx.toXDR(),
    hash: toHex(tx.hash()),
    source: tx.source,
    chunk: planned.chunk,
    validUntil: Number(tx.timeBounds?.maxTime ?? 0),
    networkPassphrase: run.network.passphrase,
    cost: planned.ready.cost,
    balances: planned.ready.balances,
  };
}

/** How long an exported smart transaction stays valid: time to sign it in a wallet and paste it back. */
export const PASTE_LIFETIME_SECONDS = 900;

/** The transaction's one operation as text: the call and its authorizations, whatever the fee or the signatures are. */
function operationOf(tx: Transaction): string {
  const envelope = tx.toEnvelope();
  if (envelope.type !== "envelopeTypeTx") throw new Error("Not a current transaction envelope");
  return (envelope.v1.tx.operations[0] as xdr.Operation).toXDR("base64");
}

function exportedSmart(prepared: PreparedSmartExecution, network: NetworkConfig): Transaction {
  const tx = TransactionBuilder.fromXDR(prepared.unsignedXdr, network.passphrase);
  if (
    prepared.networkPassphrase !== network.passphrase ||
    !(tx instanceof Transaction) ||
    tx.source !== prepared.source ||
    toHex(tx.hash()) !== prepared.hash
  ) {
    throw new ExecutionRefused(
      "The exported transaction is not the one it says, for this network. Export it again.",
      "prepared execution is inconsistent",
    );
  }
  return tx;
}

/**
 * Take in the signed transaction and send it. The chunk is planned again from the chain first (so
 * every refusal of a direct run applies), the pasted text must be the exported transaction signed
 * by its source, and what it carries (the call and the authorizations) must still be what a fresh
 * plan would send. Returns the updated proposal, like `executeNextSmartChunk`.
 */
export async function finishSmartExecution(
  p: Proposal,
  prepared: PreparedSmartExecution,
  signedXdr: string,
  run: SmartContext,
  opts: RunOptions = {},
  now: () => number = () => Date.now() / SECOND,
  /** The two steps that touch the network, replaceable so a test can watch what is recorded. */
  steps: {
    readonly plan?: typeof planSmartChunk;
    readonly submit?: typeof submitSignedExecution;
  } = {},
): Promise<Proposal> {
  const exported = exportedSmart(prepared, run.network);
  if (now() >= prepared.validUntil) {
    throw changed(
      "The exported transaction was valid for a limited time (about fifteen minutes) and it has passed. Prepare it again.",
    );
  }
  const planned = await (steps.plan ?? planSmartChunk)(p, run, prepared.source, opts);
  if (
    planned.chunk !== prepared.chunk ||
    operationOf(planned.ready.transaction) !== operationOf(exported)
  ) {
    throw changed(
      "The chunk or the approvals that count for it are not the same as when the transaction was exported.",
    );
  }
  return sendSmartChunk(
    planned,
    (beforeSend) =>
      (steps.submit ?? submitSignedExecution)(
        run.server,
        run.network,
        exported,
        signedXdr,
        beforeSend,
        {
          ...(opts.sendPacing ? { pacing: opts.sendPacing } : {}),
        },
      ),
    // The exported transaction can land until its own time bound, which is far longer than one built
    // and sent at once: the chunk is not let go as "never reached the chain" before then.
    { ...opts, landsUntil: prepared.validUntil + SMART_SLACK_SECONDS },
  );
}
