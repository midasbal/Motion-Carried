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
  return retryingReads(new rpc.Server(network.rpcUrl));
}

/** The public RPC answers with these when it is briefly overloaded; the same request is fine a moment later. */
const OVERLOADED =
  /preflight queue full|rate limit|too many requests|temporarily unavailable|retry later/i;

export function isOverloaded(e: unknown): boolean {
  if (e instanceof Error) return OVERLOADED.test(e.message);
  if (typeof e === "object" && e !== null) {
    const { code, message } = e as { code?: unknown; message?: unknown };
    return code === -32004 || (typeof message === "string" && OVERLOADED.test(message));
  }
  return false;
}

const NOT_FOUND = /account not found/i;
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Methods that only read or simulate: repeating one cannot send anything twice. Sending is never retried. */
const REPEATABLE = new Set([
  "simulateTransaction",
  "prepareTransaction",
  "getLedgerEntries",
  "getTransaction",
  "getEvents",
  "getLatestLedger",
  "getAccount",
]);

/** Retry an overloaded answer a few times with a growing wait, then give up with the original error. */
export function retryingReads(server: rpc.Server, waitMs = 600): rpc.Server {
  return new Proxy(server, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function" || typeof prop !== "string" || !REPEATABLE.has(prop)) {
        return typeof value === "function" ? value.bind(target) : value;
      }
      return async (...args: unknown[]) => {
        for (let attempt = 0; ; attempt++) {
          try {
            return await value.apply(target, args);
          } catch (e) {
            // A node that lags behind answers "Account not found" for an account that exists; it is there a
            // moment later. An account that really does not exist costs three short waits before the error.
            const lagging = prop === "getAccount" && attempt < 3 && NOT_FOUND.test(messageOf(e));
            if (!lagging && (attempt >= 5 || !isOverloaded(e))) throw e;
            await new Promise((r) => setTimeout(r, waitMs * 2 ** attempt));
          }
        }
      };
    },
  });
}
