import { basename } from "node:path";
import {
  type Approval,
  address,
  createHorizon,
  createRpc,
  i128,
  invokeAsSource,
  loadClassicAccount,
  type NetworkConfig,
  newFundedKeypair,
  type SmartProposal,
  signEd25519,
  TESTNET,
  TESTNET_CONTRACTS,
} from "@motion-carried/core";
import { Account, Keypair, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { activeSet, claimResults, record, report } from "./claims.js";

export const network: NetworkConfig = TESTNET;
export const server = createRpc(network);

export const explorer = (hash: string): string =>
  `https://stellar.expert/explorer/testnet/tx/${hash}`;

/** Thrown by finish() when the script runs inside the demo: it ends this script, not the process. */
export class ScriptEnded extends Error {
  constructor(readonly title: string) {
    super(`${title} ended`);
  }
}

/** True while `npm run demo` runs the scripts as one run; each then ends by returning, not by exiting. */
export const mode = { demo: false };

const setName = (): string => activeSet() || basename(process.argv[1] ?? "run", ".js");

function note(sentence: string, ok: boolean, detail: string, ms: number): void {
  record(setName(), sentence, ok, detail, ms);
  console.log(`${ok ? "PASS" : "FAIL"} ${sentence}  ${detail}`);
}

export function pass(claim: string, detail: string, ms = 0): void {
  note(claim, true, detail, ms);
}

export function fail(claim: string, detail: string, ms = 0): void {
  note(claim, false, detail, ms);
}

/** A thrown value as text. The RPC client rejects with plain objects at times; they must not read "[object Object]". */
export function describeError(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === "string") return e;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

/** Run a step (a claim and its check), turning a thrown error into a FAIL instead of stopping the script. */
export async function step(claim: string, fn: () => Promise<string>): Promise<void> {
  const t0 = Date.now();
  try {
    try {
      pass(claim, await fn(), Date.now() - t0);
    } catch (e) {
      // The public RPC drops a request now and then; one more try is fair, anything else is a real failure.
      if (!/fetch failed/.test(describeError(e))) throw e;
      pass(claim, await fn(), Date.now() - t0);
    }
  } catch (e) {
    fail(claim, describeError(e), Date.now() - t0);
  }
}

/** A step that is expected to be refused; the refusal is the pass. */
export async function refusal(
  claim: string,
  fn: () => Promise<unknown>,
  expect: RegExp,
): Promise<void> {
  const t0 = Date.now();
  try {
    await fn();
    fail(claim, "the call was accepted but should have been refused", Date.now() - t0);
  } catch (e) {
    const text =
      e instanceof Error ? `${e.message} ${(e as { detail?: string }).detail ?? ""}` : String(e);
    if (expect.test(text)) pass(claim, `refused: ${(e as Error).message}`, Date.now() - t0);
    else fail(claim, `refused for another reason: ${text}`, Date.now() - t0);
  }
}

/**
 * End a script. On its own it prints the claims table and exits with the status; inside the demo
 * it ends only this script (the demo prints one table for all of them).
 */
export function finish(title: string): never {
  if (mode.demo) throw new ScriptEnded(title);
  const mine = claimResults().filter((r) => r.set === setName());
  process.exit(report(mine, { title: `${title}: claims` }));
}

/**
 * Test accounts come in four sizes (XLM). On its own a script takes each one from the faucet, which
 * gives 10,000 whatever the size. In the demo they are all made up front from one faucet-funded root
 * account in a single transaction (see demo.ts), and handed out from here.
 */
export type Size = "small" | "standard" | "medium" | "large";
export const SIZE_XLM: Record<Size, number> = {
  small: 80,
  standard: 250,
  medium: 600,
  large: 1700,
};
const prefunded: Record<Size, Keypair[]> = { small: [], standard: [], medium: [], large: [] };
let faucetFallbacks = 0;

export async function funded(size: Size = "small"): Promise<Keypair> {
  const ready = prefunded[size].pop();
  if (ready) return ready;
  if (mode.demo) {
    faucetFallbacks++;
    console.log(`(no planned ${size} account left for ${setName()}: one more faucet call)`);
  }
  return newFundedKeypair(network);
}

export const faucetCallsAfterPrefund = (): number => faucetFallbacks;

/** Create every account of the plan from the root key in one transaction, and keep them for funded(). */
export async function prefund(root: Keypair, plan: Record<Size, number>): Promise<string> {
  const accounts: { kp: Keypair; size: Size }[] = [];
  for (const size of Object.keys(plan) as Size[]) {
    for (let i = 0; i < plan[size]; i++) accounts.push({ kp: Keypair.random(), size });
  }
  if (accounts.length > 100) throw new Error("A transaction holds at most 100 operations");
  const horizon = createHorizon(network);
  const info = await loadClassicAccount(horizon, root.publicKey());
  const b = new TransactionBuilder(new Account(root.publicKey(), info.sequence), {
    fee: String(1000 * accounts.length),
    networkPassphrase: network.passphrase,
  });
  for (const a of accounts) {
    b.addOperation(
      Operation.createAccount({
        destination: a.kp.publicKey(),
        startingBalance: String(SIZE_XLM[a.size]),
      }),
    );
  }
  const tx = b.setTimeout(120).build();
  tx.sign(root);
  const sent = await submitClassic(horizon, tx);
  for (const a of accounts) prefunded[a.size].push(a.kp);
  return sent.hash;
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

/** Submit a classic transaction; a rejection is reported with Horizon's result codes. */
export async function submitClassic(
  horizon: { submitTransaction(tx: never): Promise<{ hash: string; ledger: number }> },
  tx: unknown,
): Promise<{ hash: string; ledger: number }> {
  try {
    return await horizon.submitTransaction(tx as never);
  } catch (e) {
    const codes = (e as { response?: { data?: { extras?: { result_codes?: unknown } } } }).response
      ?.data?.extras?.result_codes;
    throw new Error(
      `rejected by the network: ${codes ? JSON.stringify(codes) : e instanceof Error ? e.message : String(e)}`,
    );
  }
}

/** An approver that signs every proposal with the first `count` keys, as separate parties would. */
export function ed25519Approver(
  keys: readonly Keypair[],
  verifier: string,
  count: number,
): (proposal: SmartProposal) => Promise<Approval[]> {
  return async (proposal) =>
    keys.slice(0, count).map((k) => signEd25519(JSON.parse(JSON.stringify(proposal)), k, verifier));
}

/** Create plain accounts in one classic transaction so they can receive native tokens. */
export async function createAccounts(
  funder: Keypair,
  accounts: readonly Keypair[],
): Promise<string> {
  const horizon = createHorizon(network);
  const info = await loadClassicAccount(horizon, funder.publicKey());
  const b = new TransactionBuilder(new Account(funder.publicKey(), info.sequence), {
    fee: "10000",
    networkPassphrase: network.passphrase,
  });
  for (const a of accounts) {
    b.addOperation(Operation.createAccount({ destination: a.publicKey(), startingBalance: "2" }));
  }
  const tx = b.setTimeout(120).build();
  tx.sign(funder);
  return (await submitClassic(horizon, tx)).hash;
}
