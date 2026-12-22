import { Keypair, type rpc, StrKey } from "@stellar/stellar-sdk";
import type { NetworkConfig } from "../network.js";
import { measureExtendRate } from "../rent/rate.js";
import { TESTNET_READ_SOURCE } from "../testnet.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import {
  DEPLOY_FEE_MEASURED,
  type NetworkPrices,
  SETUP_FEE_ESTIMATES,
  typicalLargestStep,
} from "./create-plan.js";
import { estimateSmartAccountDeploy, thresholdParams } from "./deploy.js";
import { ed25519Signer } from "./signers.js";
import { TESTNET_POLICIES } from "./template.js";

/**
 * How much dearer the network is now than when the cost figures in `create-plan.ts` were measured
 * (19 December 2026), as two numbers that are never below one: what writing and deploying costs
 * (a simulated deployment against the one measured) and what keeping an entry longer costs (a
 * simulated extension against the one measured). A plan that funds creations sizes them from these,
 * the same two measurements the creation plan itself prices a creation by.
 */
export interface PriceFactor {
  readonly deploy: number;
  readonly rent: number;
  /** The simulated deployment, in stroops. */
  readonly deployStroops: bigint;
  /** What the dearest step of a creation would declare at this price (see `typicalLargestStep`), in stroops. */
  readonly largestStep: bigint;
  /** False when the rent price could not be read: `rent` is then one and the figure is not a measurement. */
  readonly rentMeasured: boolean;
}

const tenths = (x: number): number => Math.max(1, Math.ceil(x * 10) / 10);

/** Measure both factors with `source`, an account that exists. Sends nothing. */
export async function measurePriceFactor(
  server: rpc.Server,
  network: NetworkConfig,
  source: string,
): Promise<PriceFactor> {
  // A deployment of the size a creation makes: three ed25519 signers (the figure the cost
  // estimates were measured with) and the threshold policy.
  const signers = [source, Keypair.random().publicKey(), Keypair.random().publicKey()].map((g) =>
    ed25519Signer(TESTNET_CONTRACTS.ed25519Verifier, StrKey.decodeEd25519PublicKey(g)),
  );
  const deployStroops = await estimateSmartAccountDeploy(server, network, source, {
    wasmHash: TESTNET_CONTRACTS.accountWasmHash,
    signers,
    policies: [{ policy: TESTNET_POLICIES.threshold, params: thresholdParams(1) }],
  });
  const rate = await measureExtendRate(server, network);
  return {
    deploy: tenths(Number(deployStroops) / Number(DEPLOY_FEE_MEASURED)),
    rent: rate
      ? tenths(Number(rate.perEntryPerDay) / Number(SETUP_FEE_ESTIMATES.extendPerEntryPerDay))
      : 1,
    deployStroops,
    largestStep: typicalLargestStep(deployStroops),
    rentMeasured: rate !== undefined,
  };
}

/** The prices as a plan states them, with when they were read, and what the dearest step of a creation would declare. */
export async function readNetworkPrices(
  server: rpc.Server,
  network: NetworkConfig,
  source: string = TESTNET_READ_SOURCE,
): Promise<{ readonly prices: NetworkPrices; readonly largestStep: bigint }> {
  const f = await measurePriceFactor(server, network, source);
  return {
    prices: {
      deploy: f.deploy,
      ...(f.rentMeasured ? { rent: f.rent } : {}),
      readAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    },
    largestStep: f.largestStep,
  };
}
