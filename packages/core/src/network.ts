import { Networks, rpc } from "@stellar/stellar-sdk";

export type NetworkName = "testnet" | "mainnet";

export interface NetworkConfig {
  readonly name: NetworkName;
  readonly passphrase: string;
  /** Soroban RPC endpoint. Mainnet has no default: operators supply their own provider. */
  readonly rpcUrl?: string;
  readonly horizonUrl: string;
  readonly friendbotUrl?: string;
  /** Approximate seconds per ledger, used only to show times to people. */
  readonly ledgerSeconds: number;
}

export const TESTNET: NetworkConfig = {
  name: "testnet",
  passphrase: Networks.TESTNET,
  rpcUrl: "https://soroban-testnet.stellar.org",
  horizonUrl: "https://horizon-testnet.stellar.org",
  friendbotUrl: "https://friendbot.stellar.org",
  ledgerSeconds: 5,
};

export const MAINNET: NetworkConfig = {
  name: "mainnet",
  passphrase: Networks.PUBLIC,
  horizonUrl: "https://horizon.stellar.org",
  ledgerSeconds: 5,
};

export function networkByName(name: string): NetworkConfig {
  if (name === "testnet") return TESTNET;
  if (name === "mainnet") return MAINNET;
  throw new Error(`Unknown network "${name}". Use "testnet" or "mainnet".`);
}

/** Identify a network from its passphrase; an unknown passphrase is an error, never a guess. */
export function networkByPassphrase(passphrase: string): NetworkConfig {
  if (passphrase === TESTNET.passphrase) return TESTNET;
  if (passphrase === MAINNET.passphrase) return MAINNET;
  throw new Error("Unknown network passphrase");
}

/**
 * Signing and submitting are allowed on the test network only, decided by the
 * network passphrase and never by the label, so a config that is named "testnet"
 * but points at another network is still refused. Mainnet is read-only in this
 * product. Every function that signs or submits calls this at the call itself;
 * the check is repeated at each of them on purpose, so that no single caller can
 * route around it.
 */
export function assertSigningAllowed(network: NetworkConfig): void {
  assertSigningPassphrase(network.passphrase, network.name);
}

/** The same rule for code that only holds a passphrase, such as the entry signers. */
export function assertSigningPassphrase(passphrase: string, label = "this network"): void {
  if (passphrase === Networks.PUBLIC) {
    throw new Error(
      `Signing and submitting are disabled on ${label}. This product only reads from mainnet.`,
    );
  }
  if (passphrase !== Networks.TESTNET) {
    throw new Error(
      `Signing and submitting are disabled on "${label}": its network passphrase is not the test network's. This product signs on the test network only.`,
    );
  }
}

/** Resolve a network by name and refuse it unless signing is allowed there. Signing helpers use this on the proposal's own network. */
export function signingNetwork(name: string): NetworkConfig {
  const network = networkByName(name);
  assertSigningAllowed(network);
  return network;
}

export function createRpc(network: NetworkConfig): rpc.Server {
  if (network.rpcUrl === undefined) {
    throw new Error(`No Soroban RPC endpoint is configured for ${network.name}.`);
  }
  return new rpc.Server(network.rpcUrl);
}
