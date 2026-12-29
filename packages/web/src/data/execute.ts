import {
  type AccountReaders,
  accountExists,
  accountSeenOnceCreated,
  type ChunkRecord,
  type ConfirmationPlan,
  type ConfirmScreen,
  checkTypedId,
  confirmScreen,
  confirmScreenFrom,
  DEFAULT_LOOKUP,
  type Decoded,
  decodesOf,
  describeBalanceCheck,
  describeFeeBump,
  type ExecutionReporter,
  executeNextClassicChunk,
  executeNextSmartChunk,
  executionReporter,
  FaucetAlreadyFunded,
  feePayerProblem,
  finishClassicExecution,
  finishSmartExecution,
  fundFromFriendbot,
  keypairSigner,
  NATIVE_UNITS,
  nextChunk,
  type PoolClient,
  type PreparedClassicExecution,
  type PreparedSmartExecution,
  type Proposal,
  plain,
  preflightProposal,
  prepareClassicExecution,
  prepareSmartExecution,
  type ReadPacing,
  type RunOptions,
  type SmartContext,
  settleEarlier,
  statusWords,
  syncSentNotes,
  TESTNET_POLICIES,
  type TxSigner,
} from "@motion-carried/core";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import type { AppEnv } from "./env.js";
import { explorerTx } from "./links.js";
import { type SharedRead, STATE_TEXT } from "./proposal.js";
import { signingRefusal } from "./signing.js";
import { failureText, plainBlock, utcMinute } from "./text.js";

/** Proposals a chunk of which may run: approved and ready, or with a chunk to settle. */
const RUNNING = new Set(["ready", "executing", "partially-executed"]);

export type ExecuteLoad =
  | { readonly kind: "unavailable"; readonly why: string }
  | { readonly kind: "ready"; readonly proposal: Proposal; readonly plan: ConfirmationPlan };

/**
 * What running the proposal does, from its decode: a payout moves funds, a rule or signer change
 * does not, and a call that can do anything the treasury can is said so. Never "moves funds" for a
 * proposal that only changes rules.
 */
export function whatExecuteDoes(decodes: readonly Decoded[]): string {
  const lines = decodes.flatMap((d) => d.lines);
  const moves = lines.some((l) => l.kind === "payout" || l.pays !== undefined);
  const changes = lines.some((l) => l.kind === "governance");
  if (lines.some((l) => l.kind === "power")) {
    return "execute sends transactions that can move any amount or replace code";
  }
  if (moves && changes) {
    return "execute sends transactions that move funds and change rules, signers or policies";
  }
  if (moves) return "execute sends transactions that move funds";
  if (changes)
    return "execute sends transactions that change rules, signers or policies and move no funds";
  return "execute sends the transactions this proposal carries, which this app does not read as a payment or a rule change";
}

async function executePlan(app: AppEnv, p: Proposal): Promise<ConfirmationPlan> {
  const screen = await confirmScreen(app.readers, () => app.client(false), app.network, p, {
    alwaysTyped: true,
  });
  return planOfExecute(screen);
}

/** What must be typed to execute, from a confirm screen made with `alwaysTyped`: the plan and the sentence about what running does. */
function planOfExecute(screen: ConfirmScreen): ConfirmationPlan {
  const says = whatExecuteDoes(decodesOf(screen.view));
  // The decode already gives "it changes rules, signers or policies": the sentence about execute is not repeated for it.
  const own = screen.plan.reasons.filter(
    (r) =>
      !(
        says.includes("change rules, signers or policies") &&
        r === "it changes rules, signers or policies"
      ),
  );
  return { ...screen.plan, reasons: [...own, says] };
}

/** Refuses, in a sentence, unless the typed text is the plan's short id. */
export function requireTypedId(plan: ConfirmationPlan, typed: string): void {
  if (!checkTypedId(plan, typed)) {
    throw new Error(
      `Type the proposal's short id (${plan.token}) to confirm; what was typed is not it. Nothing was sent.`,
    );
  }
}

/**
 * Why nothing can be sent for a proposal from this page, from what the page already holds (no
 * read): the app cannot sign, it is of another network, or it is not ready. Undefined when it can run.
 */
export function executeVerdict(app: AppEnv, p: Proposal): string | undefined {
  const refusal = signingRefusal(app);
  if (refusal) return plain(refusal);
  if (p.network !== app.network.name) {
    return plain(
      `This app is built for the ${app.network.name} and the proposal is for the ${p.network}, so nothing is sent for it here.`,
    );
  }
  if (!RUNNING.has(p.status)) {
    return plain(
      p.status === "executed"
        ? "Every chunk of this proposal has run."
        : `This proposal is ${statusWords(p)}: it is not ready to execute.`,
    );
  }
  return undefined;
}

/** The execute section from what the page has read: nothing more is read to show it. */
export function executeFrom(app: AppEnv, shared: SharedRead): ExecuteLoad {
  const why = executeVerdict(app, shared.proposal);
  if (why !== undefined) return { kind: "unavailable", why };
  return {
    kind: "ready",
    proposal: shared.proposal,
    plan: planOfExecute(confirmScreenFrom(shared.screen, { alwaysTyped: true })),
  };
}

/** The proposal as the execute section sees it, or the sentence that says why nothing can be sent for it here. */
export async function loadExecute(app: AppEnv, id: string): Promise<ExecuteLoad> {
  const refusal = signingRefusal(app);
  if (refusal) return { kind: "unavailable", why: plain(refusal) };
  const { proposal: p } = await app.client().fetch(id);
  const why = executeVerdict(app, p);
  if (why !== undefined) return { kind: "unavailable", why };
  return { kind: "ready", proposal: p, plan: await executePlan(app, p) };
}

/** What happened to one chunk, in the command line's words, with the transaction's explorer link. */
export interface ChunkOutcome {
  readonly number: number;
  readonly state: string;
  readonly txHash?: string;
  readonly ledger?: number;
  readonly explorer?: string;
}

export interface ExecuteOutcome {
  /** The pool's view of the proposal and how this run went, in a sentence. */
  readonly summary: string;
  readonly chunks: readonly ChunkOutcome[];
  /** What the run said on the way: the checks, the fee, the earlier transactions settled. */
  readonly notes: readonly string[];
  /** True when every chunk has landed. */
  readonly done: boolean;
  /** True when the run ended on a refusal or an error: the summary says which. */
  readonly stopped: boolean;
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const outcomeOf = (app: AppEnv, c: ChunkRecord): ChunkOutcome => ({
  number: c.index + 1,
  state: plain(
    c.state === "failed" && c.failure ? `${STATE_TEXT.failed} (${c.failure})` : STATE_TEXT[c.state],
  ),
  ...(c.txHash
    ? {
        txHash: plain(c.txHash),
        explorer: explorerTx(app.network.name, c.txHash),
        ...(c.ledger !== undefined ? { ledger: c.ledger } : {}),
      }
    : {}),
});

/** A run in progress: the proposal as it stands, what is said about it and who tells the pool. */
interface Run {
  p: Proposal;
  readonly client: PoolClient;
  readonly reporter: ExecutionReporter;
  readonly notes: string[];
  readonly options: RunOptions;
}

function smartContext(app: AppEnv): SmartContext {
  const server = app.readers.rpc;
  if (!server) throw new Error("No Soroban RPC is configured, so nothing can be sent here.");
  return {
    server,
    network: app.network,
    directory: TESTNET_POLICIES,
    units: NATIVE_UNITS,
    ...(app.readers.horizon ? { horizon: app.readers.horizon } : {}),
  };
}

function classicContext(app: AppEnv) {
  const horizon = app.readers.horizon;
  if (!horizon) throw new Error("No Horizon reader is configured, so nothing can be sent here.");
  return { horizon, network: app.network };
}

/**
 * What comes before anything is sent, in the command line's order: the proposal as the pool shows
 * it, what this browser sent earlier settled from the chain, and the payments checked against the
 * chain as it is now. A transaction that may still land, or a payment that would fail, stops here in
 * words.
 */
/**
 * `typed` is what the person typed to confirm; the step that sends only an already prepared
 * transaction (the signed paste) passes none, because the id was checked when it was prepared.
 */
async function begin(app: AppEnv, id: string, typed: string | undefined): Promise<Run> {
  const client = app.client();
  let p = (await client.fetch(id)).proposal;
  if (typed !== undefined) requireTypedId(await executePlan(app, p), typed);
  const reporter = executionReporter(client, p, wait);
  const notes: string[] = [];
  const earlier = await settleEarlier(
    app.notes,
    p,
    p.kind === "smart" ? { rpc: app.readers.rpc } : { horizon: app.readers.horizon },
    app.network,
    app.now(),
    DEFAULT_LOOKUP,
  );
  for (const name of earlier.unreadable) {
    notes.push(`Could not read ${name}; it was left alone.`);
  }
  for (const r of earlier.results) {
    notes.push(
      `Earlier transaction for chunk ${r.chunk + 1} (${r.txHash}): ${r.outcome}${r.detail ? `. ${r.detail}` : ""}`,
    );
  }
  if (earlier.results.length > 0) {
    p = earlier.proposal;
    reporter.note(p);
  }
  if (earlier.stop) {
    await reporter.finish();
    throw new Error(
      `${earlier.stop} Nothing was sent. A transaction sent from this browser earlier may still land or needs checking; open this page again after it has settled.`,
    );
  }
  const pre = await preflightProposal(
    app.readers,
    () => app.client(false),
    app.network,
    p,
    // A classic transaction is sent inside a fee-bump of the executor: the treasury pays nothing.
    p.kind === "classic" ? { treasuryFee: 0n, surface: "web" } : { surface: "web" },
  );
  if (pre) {
    notes.push(pre.text);
    if (!pre.report.ok) {
      throw new Error(
        `${pre.report.failures} payment${pre.report.failures === 1 ? "" : "s"} would fail now: nothing was sent. A classic transaction with one failing payment fails as a whole and still costs its fee. Cancel this proposal and draft it again.`,
      );
    }
  }
  const run: Run = {
    p,
    client,
    reporter,
    notes,
    options: {
      onUpdate: async (q) => {
        run.p = q;
        // The note of a sent transaction is written before the transaction is sent.
        syncSentNotes(app.notes, q);
        reporter.note(q);
      },
      onBalances: (chunk, balances) => {
        for (const line of describeBalanceCheck(balances))
          notes.push(`Chunk ${chunk + 1}: ${line}`);
      },
    },
  };
  return run;
}

/** The notes of a run for the page: a note laid out in lines keeps its line breaks, and any other control character is escaped. */
export const executeNotes = (notes: readonly string[]): string[] => notes.map((n) => plainBlock(n));

/** Say how the run ended: the pool's view and each chunk, or what stopped it. */
async function conclude(
  app: AppEnv,
  run: Run,
  id: string,
  stopped?: string,
): Promise<ExecuteOutcome> {
  const told = await run.reporter.finish();
  const final = (await run.client.fetch(id)).proposal;
  const parts = [
    `The pool shows the proposal ${statusWords(final)} (this run: ${statusWords(run.p)}).`,
  ];
  if (stopped) {
    parts.unshift(
      `Stopped: ${stopped} A transaction sent from this browser is noted and may still land: open this page again later, it is settled from the chain before anything is sent.`,
    );
  }
  if (told.errors.length > 0) parts.push(`The pool could not be told: ${told.errors.join("; ")}.`);
  return {
    summary: plainBlock(parts.join(" ")),
    chunks: final.chunks.map((c) => outcomeOf(app, c)),
    notes: executeNotes(run.notes),
    done: final.status === "executed",
    stopped: stopped !== undefined,
  };
}

const executorProblem = (address: string): string | undefined =>
  StrKey.isValidEd25519PublicKey(address.trim())
    ? undefined
    : "Give the G address of the account that pays the fees.";

/** Send every chunk that is ready, with `signer` as the account that pays: a chunk that cannot run stops the run. */
async function sendChunks(
  app: AppEnv,
  id: string,
  run: Run,
  signer: TxSigner,
): Promise<ExecuteOutcome> {
  const smart = run.p.kind === "smart";
  if (!smart) {
    const context = classicContext(app);
    const problem = await feePayerProblem(context.horizon, app.network, run.p, signer.publicKey);
    if (problem) throw new Error(problem);
    run.notes.push(await describeFeeBump(context.horizon, app.network, run.p, signer.publicKey));
  }
  let stopped: string | undefined;
  try {
    while (nextChunk(run.p)) {
      run.p = smart
        ? await executeNextSmartChunk(run.p, { ...smartContext(app), payer: signer }, run.options)
        : await executeNextClassicChunk(
            run.p,
            { ...classicContext(app), feePayer: signer },
            {
              ...run.options,
              lookup: DEFAULT_LOOKUP,
            },
          );
      if (run.p.chunks.some((c) => c.state === "failed")) break;
    }
  } catch (e) {
    stopped = failureText(e);
  }
  return conclude(app, run, id, stopped);
}

/**
 * Send every chunk that is ready with a connected wallet as the executor: it signs each transaction
 * (a smart treasury's) or each fee-bump (a classic treasury's), and pays. A chunk that cannot run
 * stops the run with the reason; the chunks before it have landed.
 */
export async function executeWithWallet(
  app: AppEnv,
  id: string,
  signer: TxSigner,
  typed: string,
): Promise<ExecuteOutcome> {
  const bad = executorProblem(signer.publicKey);
  if (bad) throw new Error(bad);
  return sendChunks(app, id, await begin(app, id, typed), signer);
}

/** What the page says about the key it makes for an execution, in one sentence. */
export const PAGE_KEY_SENTENCE =
  "This key is made in this page for this page load only: it pays the fees, is funded once from the test network's faucet and used again by any retry until the page is closed or reloaded, is never a signer, is never saved and is gone with the page. The approvals, not the key, authorize the payment.";

/** Why a page may not make a paying key for an execution, or undefined (the test network, with a faucet). */
export function pageKeyRefusal(app: AppEnv): string | undefined {
  const refused = signingRefusal(app);
  if (refused) return refused;
  if (app.network.name !== "testnet" || !app.network.friendbotUrl) {
    return "A key made in this page is available on the test network only: it is funded from the faucet.";
  }
  return undefined;
}

/**
 * Send every chunk that is ready, paying the fees with the key this page load made: made only
 * after the short id was typed and checked and every earlier transaction settled, funded from the
 * test network's faucet once, used as the fee source of each chunk and again by a retry. It is never a
 * signer and is never stored; a person's own secret key is never asked for.
 */
export async function executeWithPageKey(
  app: AppEnv,
  id: string,
  typed: string,
  note: (line: string) => void = () => undefined,
): Promise<ExecuteOutcome> {
  const refused = pageKeyRefusal(app);
  if (refused) throw new Error(refused);
  const run = await begin(app, id, typed);
  if (!nextChunk(run.p)) return conclude(app, run, id);
  const key = await pageKeyFor(app.network, note, undefined, pageKeyReads(app.readers));
  run.notes.push(`Fees paid by ${key.publicKey()}, a key made in this page for this load.`);
  return sendChunks(app, id, run, keypairSigner(key));
}

/** The one paying key this page load has made, with whether the faucet has funded it. Never written anywhere: a reload forgets it. */
let loadKey:
  | {
      readonly network: string;
      readonly key: Keypair;
      /** The faucet answered for this key (200, or "already funded"): it is never asked again for it. */
      faucetAnswered: boolean;
      /** The funded account is readable and the key may be used. */
      funded: boolean;
      /** The funding in progress: a second call joins it instead of asking the faucet again. */
      funding?: Promise<void>;
    }
  | undefined;

/** What the paying key needs to read of the network: whether its account exists, and to see it once the faucet made it. */
export interface PageKeyReads {
  readonly exists: (address: string) => Promise<boolean>;
  readonly seen: (address: string) => Promise<void>;
}

/**
 * The reads of the paying key: an account that exists is not funded again, and a funded one is
 * waited for. Horizon is asked first and the Soroban RPC answers when Horizon fails; "does not
 * exist" is only ever a real not-found answer, never a failed read.
 */
export function pageKeyReads(readers: AccountReaders, pacing?: ReadPacing): PageKeyReads {
  return {
    exists: (address) => accountExists(readers, address),
    seen: (address) => accountSeenOnceCreated(readers, address, pacing),
  };
}

/**
 * The key that pays fees for executions on this page load: made the first time it is needed, funded
 * from the faucet once, and used again by every retry on the same load, so a failed attempt does not
 * cost another faucet request. The moment the faucet answers 200 (or says the account is already
 * funded) the key is recorded as funded by it: a later failure to read the account, from any
 * service, only waits for the account again and never asks the faucet a second time. A key whose
 * funding failed before an answer is funded again, never replaced, unless its account already
 * exists (the faucet did make it, and only the answer was lost). Two calls at once fund once. With
 * `reads`, the funded account is waited for before the key is handed out, and a read that fails is
 * raised with a sentence naming the service, never taken as "no account".
 */
export async function pageKeyFor(
  network: AppEnv["network"],
  note: (line: string) => void = () => undefined,
  fund: (address: string) => Promise<unknown> = (address) => fundFromFriendbot(network, address),
  reads?: PageKeyReads,
): Promise<Keypair> {
  if (loadKey?.network !== network.name)
    loadKey = {
      network: network.name,
      key: Keypair.random(),
      faucetAnswered: false,
      funded: false,
    };
  const mine = loadKey;
  if (mine.funded) {
    note("Using the key this page already made and funded for this load.");
    return mine.key;
  }
  const address = mine.key.publicKey();
  mine.funding ??= (async () => {
    try {
      if (mine.faucetAnswered) {
        note(
          "The faucet already funded this load's key: it is not asked again, only the account is read.",
        );
      } else if (reads && (await reads.exists(address))) {
        note(
          "The key this page made for this load already has its account: the faucet is not asked again.",
        );
        mine.faucetAnswered = true;
      } else {
        note("Asking the test network's faucet to fund a key made for this load.");
        try {
          await fund(address);
        } catch (e) {
          // "Already funded" means the account is there: only its being readable is left to wait for.
          if (!(e instanceof FaucetAlreadyFunded)) throw e;
        }
        mine.faucetAnswered = true;
      }
      await reads?.seen(address);
      mine.funded = true;
    } finally {
      mine.funding = undefined;
    }
  })();
  await mine.funding;
  return mine.key;
}

/** Forget the key of this load (a test starts from none). */
export function forgetPageKey(): void {
  loadKey = undefined;
}

/** The transaction to sign somewhere else, and what to check before signing it. */
export type PreparedPaste =
  | { readonly kind: "classic"; readonly prepared: PreparedClassicExecution }
  | { readonly kind: "smart"; readonly prepared: PreparedSmartExecution };

export interface ExecutePaste {
  readonly prepared: PreparedPaste;
  /** The unsigned envelope to sign, exactly. */
  readonly export: string;
  readonly passphrase: string;
  /** The fee and the checks, as the command line prints them before sending. */
  readonly notes: readonly string[];
}

/** Prepare the next chunk's transaction for an executor who signs outside the page (any wallet). */
export async function prepareExecutorPaste(
  app: AppEnv,
  id: string,
  executor: string,
  typed: string,
): Promise<ExecutePaste> {
  const address = executor.trim();
  const bad = executorProblem(address);
  if (bad) throw new Error(bad);
  const run = await begin(app, id, typed);
  if (run.p.kind === "classic") {
    const context = classicContext(app);
    const prepared = await prepareClassicExecution(run.p, context, address, run.options);
    run.notes.push(await describeFeeBump(context.horizon, app.network, run.p, address));
    return {
      prepared: { kind: "classic", prepared },
      export: prepared.unsignedFeeBumpXdr,
      passphrase: prepared.networkPassphrase,
      notes: executeNotes(run.notes),
    };
  }
  const prepared = await prepareSmartExecution(run.p, smartContext(app), address, run.options);
  run.notes.push(
    ...describeBalanceCheck(prepared.balances).map((l) => `Chunk ${prepared.chunk + 1}: ${l}`),
    `This transaction is valid until ${utcMinute(prepared.validUntil)}: sign it and paste the result back before then.`,
  );
  return {
    prepared: { kind: "smart", prepared },
    export: prepared.unsignedXdr,
    passphrase: prepared.networkPassphrase,
    notes: executeNotes(run.notes),
  };
}

/** Take in the signed transaction, check it is exactly the one exported and sent by the executor, and send it. */
export async function finishExecutorPaste(
  app: AppEnv,
  id: string,
  paste: PreparedPaste,
  signed: string,
): Promise<ExecuteOutcome> {
  if (signed.trim() === "") throw new Error("Paste the signed transaction first.");
  const run = await begin(app, id, undefined);
  let stopped: string | undefined;
  try {
    run.p =
      paste.kind === "classic"
        ? await finishClassicExecution(run.p, paste.prepared, signed, classicContext(app), {
            ...run.options,
            lookup: DEFAULT_LOOKUP,
          })
        : await finishSmartExecution(run.p, paste.prepared, signed, smartContext(app), run.options);
  } catch (e) {
    stopped = failureText(e);
  }
  return conclude(app, run, id, stopped);
}
