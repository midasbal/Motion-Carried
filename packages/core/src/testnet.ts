import { Horizon, Keypair } from "@stellar/stellar-sdk";
import { assertSigningAllowed, type NetworkConfig } from "./network.js";

/** Create a fresh random key and fund it from Friendbot. Testnet only; the key lives in memory. */
export async function newFundedKeypair(network: NetworkConfig): Promise<Keypair> {
  assertSigningAllowed(network);
  if (!network.friendbotUrl) throw new Error("This network has no faucet");
  const kp = Keypair.random();
  const res = await fetch(`${network.friendbotUrl}/?addr=${encodeURIComponent(kp.publicKey())}`);
  if (!res.ok) throw new Error(`Friendbot refused to fund the account (${res.status})`);
  return kp;
}

export function createHorizon(network: NetworkConfig): Horizon.Server {
  return new Horizon.Server(network.horizonUrl);
}

/**
 * A public account that exists on testnet. It only supplies the source of read-only simulations
 * and recording runs, which need an account that exists but never sign anything.
 */
export const TESTNET_READ_SOURCE = "GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR";
