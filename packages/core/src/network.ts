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
 * Signing and submitting are allowed on testnet only. Mainnet is read-only in
 * this product, and this is the single place that rule is enforced.
 */
export function assertSigningAllowed(network: NetworkConfig): void {
  if (network.name !== "testnet") {
    throw new Error(
      `Signing and submitting are disabled on ${network.name}. This product only reads from mainnet.`,
    );
  }
}

export function createRpc(network: NetworkConfig): rpc.Server {
  if (network.rpcUrl === undefined) {
    throw new Error(`No Soroban RPC endpoint is configured for ${network.name}.`);
  }
  return new rpc.Server(network.rpcUrl);
}
