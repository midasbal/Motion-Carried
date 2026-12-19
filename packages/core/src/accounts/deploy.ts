import {
  Address,
  type Keypair,
  Operation,
  type rpc,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import { fromHex, randomBytes, toHex } from "../bytes.js";
import {
  addressOf,
  freshAccount,
  refuseUnlessAccepted,
  type TxOutcome,
  waitForTransaction,
} from "../chain.js";
import { assertSigningAllowed, type NetworkConfig } from "../network.js";
import { address, i128, scMap, scStruct, u32, vec } from "../scval.js";
import { assertPinned, chainReader, type PinTarget, type WasmHashReader } from "./pins.js";
import { requireSupportedWasm } from "./registry.js";
import { type SignerRef, signerScVal } from "./signers.js";

/** Install parameters of the threshold policy: how many signers must approve. */
export const thresholdParams = (threshold: number): xdr.ScVal =>
  scStruct({ threshold: u32(threshold) });

/** Install parameters of the spending limit policy: a total per period of ledgers, in token base units. */
export const spendingLimitParams = (limit: bigint, periodLedgers: number): xdr.ScVal =>
  scStruct({ spending_limit: i128(limit), period_ledgers: u32(periodLedgers) });

export interface PolicyInstall {
  readonly policy: string;
  readonly params: xdr.ScVal;
}

/** Policies as the map the account expects: policy address to install parameters. */
export const policiesMap = (policies: readonly PolicyInstall[]): xdr.ScVal =>
  scMap(policies.map((p) => [address(p.policy), p.params] as const));

async function sendPrepared(
  server: rpc.Server,
  network: NetworkConfig,
  source: Keypair,
  operation: xdr.Operation,
): Promise<TxOutcome> {
  assertSigningAllowed(network);
  const account = await freshAccount(server, source.publicKey());
  const tx = new TransactionBuilder(account, {
    fee: "10000000",
    networkPassphrase: network.passphrase,
  })
    .addOperation(operation)
    .setTimeout(120)
    .build();
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(source);
  const sent = await server.sendTransaction(prepared);
  refuseUnlessAccepted(sent);
  const out = await waitForTransaction(server, sent.hash);
  if (out.status !== "SUCCESS") throw new Error(`Transaction ${sent.hash} failed`);
  return out;
}

export interface DeployAccountParams {
  readonly wasmHash: string;
  readonly signers: readonly SignerRef[];
  readonly policies: readonly PolicyInstall[];
  /** Reads the code of the contracts the treasury will rely on; the default asks the network. */
  readonly readWasmHashes?: WasmHashReader;
}

/** The contracts a new account would trust: its policies and the verifiers of its signers. */
export function reliedOn(
  signers: readonly SignerRef[],
  policies: readonly PolicyInstall[],
): PinTarget[] {
  return [
    ...policies.map((p): PinTarget => ({ address: p.policy, role: "policy" })),
    ...signers.flatMap((s): PinTarget[] =>
      s.kind === "external" ? [{ address: s.verifier, role: "verifier" }] : [],
    ),
  ];
}

/**
 * Deploy an account instance from a mapped wasm hash. The Default rule is created by the
 * constructor. Refuses, before anything is sent, when a policy or a signer's verifier is not the
 * pinned code (or cannot be read): a treasury is never built on a contract the product has not reviewed.
 */
export async function deploySmartAccount(
  server: rpc.Server,
  network: NetworkConfig,
  funder: Keypair,
  params: DeployAccountParams,
): Promise<{ account: string; outcome: TxOutcome }> {
  requireSupportedWasm(params.wasmHash);
  await assertPinned(
    params.readWasmHashes ?? chainReader(server),
    reliedOn(params.signers, params.policies),
  );
  const op = Operation.createCustomContract({
    address: new Address(funder.publicKey()),
    wasmHash: fromHex(params.wasmHash),
    salt: randomBytes(32),
    constructorArgs: [vec(params.signers.map(signerScVal)), policiesMap(params.policies)],
  });
  const outcome = await sendPrepared(server, network, funder, op);
  if (!outcome.returnValue) throw new Error("The deployment returned no address");
  return { account: addressOf(outcome.returnValue), outcome };
}

/** Upload contract code and return its hash. */
export async function uploadWasm(
  server: rpc.Server,
  network: NetworkConfig,
  funder: Keypair,
  wasm: Uint8Array,
): Promise<{ wasmHash: string; outcome: TxOutcome }> {
  const outcome = await sendPrepared(
    server,
    network,
    funder,
    Operation.uploadContractWasm({ wasm }),
  );
  const wasmHash =
    outcome.returnValue?.type === "scvBytes" ? toHex(outcome.returnValue.bytes.value) : undefined;
  if (!wasmHash) throw new Error("The upload returned no hash");
  return { wasmHash, outcome };
}

/** Create an instance of uploaded code. */
export async function deployContract(
  server: rpc.Server,
  network: NetworkConfig,
  funder: Keypair,
  wasmHash: string,
  constructorArgs: readonly xdr.ScVal[] = [],
): Promise<{ contract: string; outcome: TxOutcome }> {
  const op = Operation.createCustomContract({
    address: new Address(funder.publicKey()),
    wasmHash: fromHex(wasmHash),
    salt: randomBytes(32),
    constructorArgs: [...constructorArgs],
  });
  const outcome = await sendPrepared(server, network, funder, op);
  if (!outcome.returnValue) throw new Error("The deployment returned no address");
  return { contract: addressOf(outcome.returnValue), outcome };
}
