import {
  address,
  createRpc,
  i128,
  invokeAsSource,
  type NetworkConfig,
  newFundedKeypair,
  TESTNET,
  TESTNET_CONTRACTS,
} from "@motion-carried/core";
import type { Keypair } from "@stellar/stellar-sdk";

export const network: NetworkConfig = TESTNET;
export const server = createRpc(network);

export const explorer = (hash: string): string =>
  `https://stellar.expert/explorer/testnet/tx/${hash}`;

const results: { claim: string; ok: boolean; detail: string }[] = [];

export function pass(claim: string, detail: string): void {
  results.push({ claim, ok: true, detail });
  console.log(`PASS ${claim}  ${detail}`);
}

export function fail(claim: string, detail: string): void {
  results.push({ claim, ok: false, detail });
  console.log(`FAIL ${claim}  ${detail}`);
}

/** Run a step, turning a thrown error into a FAIL line instead of stopping the script. */
export async function step(claim: string, fn: () => Promise<string>): Promise<void> {
  try {
    pass(claim, await fn());
  } catch (e) {
    fail(claim, e instanceof Error ? e.message : String(e));
  }
}

/** A step that is expected to be refused; the refusal is the pass. */
export async function refusal(
  claim: string,
  fn: () => Promise<unknown>,
  expect: RegExp,
): Promise<void> {
  try {
    await fn();
    fail(claim, "the call was accepted but should have been refused");
  } catch (e) {
    const text =
      e instanceof Error ? `${e.message} ${(e as { detail?: string }).detail ?? ""}` : String(e);
    if (expect.test(text)) pass(claim, `refused: ${(e as Error).message}`);
    else fail(claim, `refused for another reason: ${text}`);
  }
}

export function finish(title: string): never {
  const bad = results.filter((r) => !r.ok).length;
  console.log(`\n${title}: ${results.length - bad} passed, ${bad} failed`);
  process.exit(bad === 0 ? 0 : 1);
}

export const funded = (): Promise<Keypair> => newFundedKeypair(network);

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
