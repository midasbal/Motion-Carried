import { basename } from "node:path";
import {
  type Approval,
  address,
  createHorizon,
  createRpc,
  i128,
  invokeAsSource,
  loadClassicAccount,
  measurePriceFactor,
  type NetworkConfig,
  newFundedKeypair,
  RPC_SILENT_RETRIES,
  type SmartProposal,
  signEd25519,
  TESTNET,
  TESTNET_CONTRACTS,
  waitForTransaction,
} from "@motion-carried/core";
import { Account, Keypair, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { describeError, judgeRefusal, withRetry } from "./checks.js";
import {
  activeSet,
  claimResults,
  inClaim,
  record,
  recordSetup,
  report,
  type Status,
  setupResults,
} from "./claims.js";
import {
  BASELINE_PRICES,
  creationKeyXlm,
  type Plan,
  type Prices,
  planCount,
  type Size,
  sizeXlm,
  submitInHalves,
} from "./plan.js";
import { noteRefusalIn, priceSkipFor } from "./price-block.js";
import { ClassicOutcomeUnknown, setupFee, submitClassic } from "./submit.js";

export const network: NetworkConfig = TESTNET;
export const server = createRpc(network, RPC_SILENT_RETRIES);

export { describeError };

export const explorer = (hash: string): string =>
  `https://stellar.expert/explorer/testnet/tx/${hash}`;

/** Thrown by finish() when the script runs inside the demo: it ends this script, not the process. */
export class ScriptEnded extends Error {
  constructor(readonly title: string) {
    super(`${title} ended`);
  }
}

/**
 * Throw this from a step when a tool or condition the check needs is missing: the claim is then
 * recorded as SKIP with the reason, and never as PASS.
 */
export class Skip extends Error {}

/**
 * `demo`: true while `npm run demo` runs the scripts as one run; each then ends by returning, not
 * by exiting.
 */
export const mode = {
  demo: false,
  poolBuild: undefined as string | undefined,
  /** What the run measured the test network's prices to be (the demo does it once, at its start). */
  prices: undefined as Prices | undefined,
};

/**
 * The balance a key needs to create one treasury at the prices of this moment, as the text an
 * account creation takes: the prices are read again each time (they move while a run goes on),
 * from `payer`, an account that exists; if they cannot be read, the ones the run measured at its
 * start. Never below what the creation plan will ask of the key.
 */
export async function creationXlm(payer: Keypair): Promise<string> {
  const now = await measurePriceFactor(server, network, payer.publicKey()).then(
    (p) => ({ deploy: p.deploy, rent: p.rent }),
    () => mode.prices ?? BASELINE_PRICES,
  );
  return String(creationKeyXlm(now));
}

/** Scripts whose file name differs from the set name `npm run demo -- --list` prints: run alone they use the set name too, so a claim has one id everywhere. */
const SET_OF_FILE: Readonly<Record<string, string>> = {
  "safe-treasury": "safe",
  "mixed-signers": "mixed",
  "wallet-signing": "wallet",
  "check-fix": "checkfix",
};
export const setNameOfFile = (file: string): string => SET_OF_FILE[file] ?? file;

const setName = (): string =>
  activeSet() || setNameOfFile(basename(process.argv[1] ?? "run", ".js"));

function note(sentence: string, status: Status, detail: string, ms: number): void {
  record(setName(), sentence, status, detail, ms);
  console.log(`${status.padEnd(8)} ${sentence}  ${detail}`);
}

export function pass(claim: string, detail: string, ms = 0): void {
  note(claim, "PASS", detail, ms);
}

export function fail(claim: string, detail: string, ms = 0): void {
  note(claim, "FAIL", detail, ms);
}

/** An experiment that records what happened and asserts nothing about it. */
export function observe(claim: string, detail: string, ms = 0): void {
  note(claim, "OBSERVED", detail, ms);
}

export function skip(claim: string, reason: string, ms = 0): void {
  note(claim, "SKIP", reason, ms);
}

export interface StepOptions {
  /**
   * `"read-only"` allows ONE more try after a dropped network request. Only for a check that reads
   * and never sends a transaction, posts to a pool or spends from a faucet: a second try after a
   * partial success would send twice. Without it a check runs exactly once, whatever it throws.
   */
  readonly retry?: "read-only";
}

/** How one check ended: the status, the evidence text and the time it took. */
export interface Outcome {
  readonly status: Status;
  readonly detail: string;
  readonly ms: number;
}

/**
 * Run a check once and say how it ended: the result string is the evidence. A thrown Skip is a
 * SKIP, any other throw a FAIL. A check is never run a second time unless it is marked
 * `retry: "read-only"` (see StepOptions): no step that sends money or posts to a pool is retried.
 * Nothing is recorded here: the story's two lanes use this to collect their results and record
 * them in a fixed order (story-lanes.ts).
 */
export async function attempt(
  fn: () => Promise<string>,
  onDone: Status,
  opts: StepOptions = {},
): Promise<Outcome> {
  const t0 = Date.now();
  try {
    const detail = opts.retry === "read-only" ? await withRetry(fn) : await fn();
    return { status: onDone, detail, ms: Date.now() - t0 };
  } catch (e) {
    if (e instanceof Skip) return { status: "SKIP", detail: e.message, ms: Date.now() - t0 };
    // The product refused to create a treasury because the network's fees are far above their
    // usual level: the claim is skipped with that sentence, never passed and never failed.
    const text = describeError(e);
    noteRefusalIn(text);
    const price = priceSkipFor(text);
    if (price) return { status: "SKIP", detail: price, ms: Date.now() - t0 };
    return { status: "FAIL", detail: text, ms: Date.now() - t0 };
  }
}

async function run(
  claim: string,
  fn: () => Promise<string>,
  onDone: Status,
  opts: StepOptions = {},
): Promise<void> {
  const o = await attempt(() => inClaim(claim, fn), onDone, opts);
  note(claim, o.status, o.detail, o.ms);
}

/** A claim and the check behind it: the check must assert the outcome, and throws when it does not hold. */
export const step = (
  claim: string,
  fn: () => Promise<string>,
  opts: StepOptions = {},
): Promise<void> => run(claim, fn, "PASS", opts);

/** An experiment: it must run to its end, but what the network answered is only recorded (OBSERVED). */
export const observed = (
  claim: string,
  fn: () => Promise<string>,
  opts: StepOptions = {},
): Promise<void> => run(claim, fn, "OBSERVED", opts);

/**
 * A setup step: it makes the world a claim needs (an account, a deployment) and asserts nothing
 * about the product, so it is not a claim and not in the counts. It still takes an id number so
 * the claims after it keep theirs. It runs once. A setup that throws fails the run. Returns false
 * when it failed (then the world it makes is not there).
 */
export async function setup(
  title: string,
  fn: () => Promise<string>,
  opts: StepOptions = {},
): Promise<boolean> {
  try {
    const work = (): Promise<string> => inClaim(`setup: ${title}`, fn);
    const detail = opts.retry === "read-only" ? await withRetry(work) : await work();
    recordSetup(setName(), title, true, detail);
    console.log(`setup    ${title}  ${detail}`);
    return true;
  } catch (e) {
    const text = describeError(e);
    noteRefusalIn(text);
    const price = priceSkipFor(text);
    if (price) {
      recordSetup(setName(), title, true, `SKIPPED: ${price}`);
      console.log(`setup    SKIPPED ${title}  ${price}`);
      return false;
    }
    recordSetup(setName(), title, false, text);
    console.log(`SETUP FAILED ${title}  ${text}`);
    return false;
  }
}

/**
 * A step that is expected to be refused; the refusal is the pass. `expect` must match the
 * product's own plain error text or a specific error code, not a word that unrelated failures
 * share. A network failure (fetch failed, a timeout) is never a refusal: the claim fails with
 * that said. It runs once unless marked `retry: "read-only"` (a simulation or a read that cannot
 * send anything), which allows one more try after a dropped request.
 */
export async function refusal(
  claim: string,
  fn: () => Promise<unknown>,
  expect: RegExp,
  opts: StepOptions = {},
): Promise<void> {
  const o = await attemptRefusal(() => inClaim(claim, fn), expect, opts);
  note(claim, o.status, o.detail, o.ms);
}

/** The outcome of a step that is expected to be refused (see refusal): nothing is recorded. */
export async function attemptRefusal(
  fn: () => Promise<unknown>,
  expect: RegExp,
  opts: StepOptions = {},
): Promise<Outcome> {
  const t0 = Date.now();
  const once = async (): Promise<string | undefined> => {
    try {
      await fn();
      return undefined;
    } catch (e) {
      const v = judgeRefusal(e, expect);
      if (v.kind === "network") throw e;
      return `${v.kind}:${v.kind === "refused" ? describeError(e) : v.text}`;
    }
  };
  const ms = (): number => Date.now() - t0;
  try {
    const out = opts.retry === "read-only" ? await withRetry(once) : await once();
    if (out === undefined)
      return {
        status: "FAIL",
        detail: "the call was accepted but should have been refused",
        ms: ms(),
      };
    if (out.startsWith("refused:"))
      return { status: "PASS", detail: `refused: ${out.slice(8)}`, ms: ms() };
    return { status: "FAIL", detail: `refused for another reason: ${out.slice(6)}`, ms: ms() };
  } catch (e) {
    return {
      status: "FAIL",
      detail: `the network failed, so the refusal was not checked: ${describeError(e)}`,
      ms: ms(),
    };
  }
}

/**
 * End a script. On its own it prints the claims table and exits with the status; inside the demo
 * it ends only this script (the demo prints one table for all of them).
 */
export function finish(title: string): never {
  if (mode.demo) throw new ScriptEnded(title);
  const mine = claimResults().filter((r) => r.set === setName());
  const mySetups = setupResults().filter((r) => r.set === setName());
  process.exit(report(mine, { title: `${title}: claims`, setups: mySetups }));
}

/**
 * Test accounts come in four sizes (XLM, in plan.ts). On its own a script takes each one from the
 * faucet, which gives 10,000 whatever the size. In the demo they are made up front from one
 * faucet-funded root account (see demo.ts), and handed out from here.
 */
export type { Size };

const prefunded: Record<Size, Keypair[]> = {
  small: [],
  standard: [],
  medium: [],
  large: [],
  creator: [],
};
let faucetFallbacks = 0;
let directFaucet = 0;

/**
 * Count a faucet call a script makes outside funded(): a separate `carried key new --fund`
 * process asks the faucet itself, so it cannot draw from the planned accounts. The demo adds
 * these to the faucet calls it reports.
 */
export function noteFaucetCall(count = 1): void {
  directFaucet += count;
}

export const directFaucetCalls = (): number => directFaucet;

export async function funded(size: Size = "small"): Promise<Keypair> {
  const ready = prefunded[size].pop();
  if (ready) return ready;
  if (mode.demo) {
    faucetFallbacks++;
    console.log(`(no planned ${size} account left for ${setName()}: one more faucet call)`);
  }
  // The faucet call asks again on a timeout or an overloaded faucet (core), and only ever creates one new account.
  return newFundedKeypair(network);
}

export const faucetCallsAfterPrefund = (): number => faucetFallbacks;

const MAX_OPS = 100;

async function accountExists(
  horizon: ReturnType<typeof createHorizon>,
  batch: readonly { kp: Keypair }[],
): Promise<boolean> {
  const first = batch[0]?.kp.publicKey();
  if (!first) return false;
  return horizon.loadAccount(first).then(
    () => true,
    () => false,
  );
}

/**
 * Create the accounts of the plan from the root key and keep them for funded(). It never throws
 * for underfunding or a rejected transaction: a rejected batch is split in halves and tried again,
 * a single account that still cannot be made is dropped, and funded() takes the faucet for
 * whatever is missing. Returns what was made.
 */
export async function prefund(
  root: Keypair,
  plan: Plan,
  prices: Prices = BASELINE_PRICES,
): Promise<{ hashes: string[]; created: number; wanted: number }> {
  const accounts: { kp: Keypair; size: Size }[] = [];
  // Largest first: if the root runs short, it is the small accounts that fall back to the faucet.
  for (const size of (["creator", "large", "medium", "standard", "small"] as Size[]).sort(
    (a, b) => sizeXlm(b, prices) - sizeXlm(a, prices),
  )) {
    for (let i = 0; i < plan[size]; i++) accounts.push({ kp: Keypair.random(), size });
  }
  const horizon = createHorizon(network);
  const hashes: string[] = [];
  let created = 0;
  const submit = async (batch: readonly (typeof accounts)[number][]): Promise<void> => {
    const info = await loadClassicAccount(horizon, root.publicKey());
    const b = new TransactionBuilder(new Account(root.publicKey(), info.sequence), {
      fee: await setupFee(horizon),
      networkPassphrase: network.passphrase,
    });
    for (const a of batch) {
      b.addOperation(
        Operation.createAccount({
          destination: a.kp.publicKey(),
          startingBalance: String(sizeXlm(a.size, prices)),
        }),
      );
    }
    const tx = b.setTimeout(120).build();
    tx.sign(root);
    try {
      hashes.push((await submitClassic(horizon, tx)).hash);
    } catch (e) {
      // The transaction cannot land any more once the wait is over, but one read of its first
      // destination settles whether it did: sending the batch again would fail on accounts that exist.
      if (!(e instanceof ClassicOutcomeUnknown) || !(await accountExists(horizon, batch))) throw e;
      hashes.push(e.hash);
    }
  };
  let silent = false;
  for (let i = 0; i < accounts.length; i += MAX_OPS) {
    if (silent) break;
    const made = await submitInHalves(accounts.slice(i, i + MAX_OPS), submit, {
      budget: 12,
      onReject: (size, e) =>
        console.log(`Creating ${size} planned accounts failed (${describeError(e)}).`),
      // A network that did not answer for two minutes is not asked again for the other batches.
      giveUp: (e) => (silent = e instanceof ClassicOutcomeUnknown),
    });
    for (const a of made) prefunded[a.size].push(a.kp);
    created += made.length;
  }
  if (created < planCount(plan)) {
    console.log(
      `Only ${created} of ${planCount(plan)} planned accounts were created; the rest come from the faucet one by one.`,
    );
  }
  return { hashes, created, wanted: planCount(plan) };
}

/** Move native tokens from a funded key to any address through the native asset contract. */
export async function sendNative(from: Keypair, to: string, stroops: bigint): Promise<string> {
  const out = await invokeAsSource(server, network, from, {
    contract: TESTNET_CONTRACTS.nativeAsset,
    function: "transfer",
    args: [address(from.publicKey()), address(to), i128(stroops)],
  });
  if (out.status !== "SUCCESS") throw new Error(`The funding transfer failed (${out.hash})`);
  return out.hash;
}

export const XLM = 10_000_000n;

/** Wait until a Soroban transaction is final (as long as it can still land) and say whether it succeeded. */
export async function onChain(hash: string): Promise<boolean> {
  return (await waitForTransaction(server, hash)).status === "SUCCESS";
}

/** Every hash must be a successful transaction on the chain; an empty list is a failure, not a pass. */
export async function allOnChain(hashes: readonly string[]): Promise<void> {
  if (hashes.length === 0) throw new Error("no transaction hash was printed");
  for (const h of hashes)
    if (!(await onChain(h))) throw new Error(`${h} is not successful on chain`);
}

/**
 * Wait until the ledger is past `target`, for at most `maxMs` (default ten minutes): a network that
 * has stopped closing ledgers ends the wait with a plain sentence instead of hanging the run.
 */
export async function waitForLedgerPast(
  target: number,
  opts: { latest?: () => Promise<number>; maxMs?: number; pollMs?: number } = {},
): Promise<void> {
  const latest = opts.latest ?? (async () => (await server.getLatestLedger()).sequence);
  const maxMs = opts.maxMs ?? 10 * 60_000;
  const end = Date.now() + maxMs;
  while ((await latest()) <= target) {
    if (Date.now() >= end)
      throw new Error(
        `The ledger did not pass ${target} within ${Math.round(maxMs / 60_000)} minutes: the network may have stopped closing ledgers.`,
      );
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 10_000));
  }
}

/** Explorer links of transactions, separated by spaces. */
export const links = (hashes: readonly string[]): string => hashes.map(explorer).join(" ");

/** An approver that signs every proposal with the first `count` keys, as separate parties would. */
export function ed25519Approver(
  keys: readonly Keypair[],
  verifier: string,
  count: number,
): (proposal: SmartProposal) => Promise<Approval[]> {
  return async (proposal) =>
    keys.slice(0, count).map((k) => signEd25519(JSON.parse(JSON.stringify(proposal)), k, verifier));
}

/** The native balance of an account, in stroops. */
export async function nativeBalance(id: string): Promise<bigint> {
  const account = await createHorizon(network).loadAccount(id);
  const native = account.balances.find((b) => b.asset_type === "native");
  return BigInt((native?.balance ?? "0").replace(".", ""));
}

/** Create plain accounts in one classic transaction so they can receive native tokens. */
export async function createAccounts(
  funder: Keypair,
  accounts: readonly Keypair[],
  /** XLM each account starts with: 2 covers its reserve only; more is what it can spend. */
  startingBalance = "2",
): Promise<string> {
  const horizon = createHorizon(network);
  const info = await loadClassicAccount(horizon, funder.publicKey());
  const b = new TransactionBuilder(new Account(funder.publicKey(), info.sequence), {
    fee: await setupFee(horizon),
    networkPassphrase: network.passphrase,
  });
  for (const a of accounts) {
    b.addOperation(Operation.createAccount({ destination: a.publicKey(), startingBalance }));
  }
  const tx = b.setTimeout(120).build();
  tx.sign(funder);
  return (await submitClassic(horizon, tx)).hash;
}
