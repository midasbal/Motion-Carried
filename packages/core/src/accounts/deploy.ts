import {
  Address,
  hash,
  type Keypair,
  Operation,
  type rpc,
  StrKey,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { fromHex, randomBytes, toHex } from "../bytes.js";
import {
  addressOf,
  freshAccount,
  inclusionFee,
  refuseUnlessAccepted,
  simulate,
  TransactionUnknown,
  type TxOutcome,
  waitForTransaction,
} from "../chain.js";
import { assertSigningAllowed, type NetworkConfig } from "../network.js";
import { address, i128, scMap, scStruct, u32, vec } from "../scval.js";
import { asTxSigner, type TxSigner } from "../signer.js";
import { prepareSorobanTransaction, sendSoroban } from "../soroban-send.js";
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
  who: Keypair | TxSigner,
  operation: xdr.Operation,
): Promise<TxOutcome> {
  assertSigningAllowed(network);
  const source = asTxSigner(who);
  const account = await freshAccount(server, source.publicKey);
  const tx = new TransactionBuilder(account, {
    fee: (await inclusionFee(server)).toString(),
    networkPassphrase: network.passphrase,
  })
    .addOperation(operation)
    .setTimeout(120)
    .build();
  const { sent, hash } = await sendSoroban(
    server,
    source,
    await prepareSorobanTransaction(server, tx),
    network.passphrase,
  );
  refuseUnlessAccepted(sent);
  const out = await waitForTransaction(server, hash);
  if (out.status !== "SUCCESS") throw new Error(`Transaction ${hash} failed`);
  return out;
}

/**
 * The address a contract created by `deployer` with this salt gets: the network id, the deployer
 * and the salt decide it, so it is known before the transaction lands.
 */
export function contractIdFromSalt(passphrase: string, deployer: string, salt: Uint8Array): string {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(new TextEncoder().encode(passphrase)),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: new Address(deployer).toScAddress(),
          salt: salt as never,
        }),
      ),
    }),
  );
  return StrKey.encodeContract(hash(preimage.toXDR()));
}

/**
 * The address the network says a deployment created, held against the address its deployer and
 * salt decide. They are the same unless the answer came from somewhere that is wrong or lying, and a
 * treasury is never put to use at an address that was not worked out here.
 */
export function confirmDeployedAddress(
  network: NetworkConfig,
  deployer: string,
  salt: Uint8Array,
  returned: string,
): string {
  const expected = contractIdFromSalt(network.passphrase, deployer, salt);
  if (returned !== expected) {
    throw new Error(
      `The node says the new contract is ${returned}, but its deployer and salt decide ${expected}. Nothing was used: look both addresses up before going on.`,
    );
  }
  return returned;
}

/**
 * A deployment the network took but whose result did not show up in time. The transaction may still
 * land; the contract it would create is at `contract`, derived from the deployer and the salt, so a
 * person can look that address up (and the hash) instead of deploying a second one.
 */
export class DeploymentUnknown extends TransactionUnknown {
  readonly contract: string;
  constructor(unknown: TransactionUnknown, contract: string) {
    super(
      unknown.hash,
      unknown.attempts,
      unknown.seconds,
      `If it landed, the contract it created is ${contract}.`,
    );
    this.name = "DeploymentUnknown";
    this.contract = contract;
  }
}

/** Send a deployment; a result that does not arrive in time says where the contract would be. */
async function sendDeployment(
  server: rpc.Server,
  network: NetworkConfig,
  funder: Keypair | TxSigner,
  operation: xdr.Operation,
  salt: Uint8Array,
): Promise<TxOutcome> {
  try {
    return await sendPrepared(server, network, funder, operation);
  } catch (e) {
    if (e instanceof TransactionUnknown) {
      throw new DeploymentUnknown(
        e,
        contractIdFromSalt(network.passphrase, asTxSigner(funder).publicKey, salt),
      );
    }
    throw e;
  }
}

export interface DeployAccountParams {
  readonly wasmHash: string;
  readonly signers: readonly SignerRef[];
  readonly policies: readonly PolicyInstall[];
  /** Reads the code of the contracts the treasury will rely on; the default asks the network. */
  readonly readWasmHashes?: WasmHashReader;
  /**
   * With the deployer, decides the account's address. The default is a fresh random salt; a caller
   * that may run the same deployment twice passes the same salt both times, so the second run can
   * find the account the first one made.
   */
  readonly salt?: Uint8Array;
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
  funder: Keypair | TxSigner,
  params: DeployAccountParams,
): Promise<{ account: string; outcome: TxOutcome }> {
  requireSupportedWasm(params.wasmHash);
  await assertPinned(
    params.readWasmHashes ?? chainReader(server, { fresh: true }),
    reliedOn(params.signers, params.policies),
  );
  const salt = params.salt ?? randomBytes(32);
  const op = Operation.createCustomContract({
    address: new Address(asTxSigner(funder).publicKey),
    wasmHash: fromHex(params.wasmHash),
    salt,
    constructorArgs: [vec(params.signers.map(signerScVal)), policiesMap(params.policies)],
  });
  const outcome = await sendDeployment(server, network, funder, op, salt);
  if (!outcome.returnValue) throw new Error("The deployment returned no address");
  return {
    account: confirmDeployedAddress(
      network,
      asTxSigner(funder).publicKey,
      salt,
      addressOf(outcome.returnValue),
    ),
    outcome,
  };
}

/** Upload contract code and return its hash. */
export async function uploadWasm(
  server: rpc.Server,
  network: NetworkConfig,
  funder: Keypair | TxSigner,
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
  funder: Keypair | TxSigner,
  wasmHash: string,
  constructorArgs: readonly xdr.ScVal[] = [],
): Promise<{ contract: string; outcome: TxOutcome }> {
  const salt = randomBytes(32);
  const op = Operation.createCustomContract({
    address: new Address(asTxSigner(funder).publicKey),
    wasmHash: fromHex(wasmHash),
    salt,
    constructorArgs: [...constructorArgs],
  });
  const outcome = await sendDeployment(server, network, funder, op, salt);
  if (!outcome.returnValue) throw new Error("The deployment returned no address");
  return {
    contract: confirmDeployedAddress(
      network,
      asTxSigner(funder).publicKey,
      salt,
      addressOf(outcome.returnValue),
    ),
    outcome,
  };
}

/** The base fee every operation pays for being included when the network is not congested, in stroops. */
const INCLUSION_FEE = 100n;

/**
 * What the network says one contract-creating operation will cost, from a simulation: the
 * resource fee (which includes the rent the new entries pay) plus the inclusion fee. Nothing is
 * signed or sent. The amount charged can be lower, because part of the resource fee is refunded.
 */
async function simulateCreationFee(
  server: rpc.Server,
  network: NetworkConfig,
  source: string,
  operation: xdr.Operation,
): Promise<bigint> {
  const account = await freshAccount(server, source);
  const tx = new TransactionBuilder(account, {
    fee: "10000000",
    networkPassphrase: network.passphrase,
  })
    .addOperation(operation)
    .setTimeout(120)
    .build();
  const sim = await simulate(server, tx, { what: "The deployment" });
  if ("error" in sim) throw new Error(`The network would refuse this deployment: ${sim.error}`);
  return BigInt(sim.minResourceFee) + INCLUSION_FEE;
}

/** The simulated fee of `deploySmartAccount` with the same parameters, in stroops. Sends nothing. */
export async function estimateSmartAccountDeploy(
  server: rpc.Server,
  network: NetworkConfig,
  source: string,
  params: DeployAccountParams,
): Promise<bigint> {
  requireSupportedWasm(params.wasmHash);
  return simulateCreationFee(
    server,
    network,
    source,
    Operation.createCustomContract({
      address: new Address(source),
      wasmHash: fromHex(params.wasmHash),
      salt: randomBytes(32),
      constructorArgs: [vec(params.signers.map(signerScVal)), policiesMap(params.policies)],
    }),
  );
}

/** The simulated fee of `deployContract` with the same parameters, in stroops. Sends nothing. */
export async function estimateContractDeploy(
  server: rpc.Server,
  network: NetworkConfig,
  source: string,
  wasmHash: string,
  constructorArgs: readonly xdr.ScVal[] = [],
): Promise<bigint> {
  return simulateCreationFee(
    server,
    network,
    source,
    Operation.createCustomContract({
      address: new Address(source),
      wasmHash: fromHex(wasmHash),
      salt: randomBytes(32),
      constructorArgs: [...constructorArgs],
    }),
  );
}
