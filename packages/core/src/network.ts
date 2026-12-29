import { Networks, rpc } from "@stellar/stellar-sdk";
import { holdRpcReads, type ReadPacing } from "./read-after-write.js";
import { asServiceFailure } from "./service-answer.js";

/** How a failed answer of the Soroban RPC names it. */
export const RPC_NAME = "The Soroban RPC";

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

/**
 * The Soroban RPC of a network, with the retrying reads below. `silentRetries` is how many more
 * times a read is asked when the node took it and never answered (see `retryingReads`); the
 * program that waits for a person, such as the command line, passes it, a pool that fails over to
 * another node does not.
 */
export function createRpc(network: NetworkConfig, silentRetries = 0): rpc.Server {
  if (network.rpcUrl === undefined) {
    throw new Error(`No Soroban RPC endpoint is configured for ${network.name}.`);
  }
  return retryingReads(
    new rpc.Server(network.rpcUrl),
    RPC_READ_WAIT_MS,
    {},
    RPC_CALL_TIMEOUT_MS,
    silentRetries,
  );
}

/** The reads of a treasury's state that give the same answer to the same question within one draft: a simulation of a given transaction, and the entries of given keys. The ledger's own position and the node's health are never held. */
const SAME_DRAFT_READS: ReadonlySet<string> = new Set([
  "simulateTransaction",
  "_simulateTransaction",
  "getLedgerEntries",
]);

/**
 * An RPC for ONE draft: a read of the treasury asked twice with exactly the same question (the same
 * transaction to simulate, the same ledger keys) is asked of the node once while the draft goes on,
 * and the second caller gets the first one's answer. Made fresh for each draft and dropped with it,
 * so nothing is kept from one draft to the next, where the chain may have moved. A failed read is not
 * held (the next ask goes to the node), and a question that cannot be written down exactly is asked as it is.
 */
export function sameDraftReads(server: rpc.Server): rpc.Server {
  const held = new Map<string, Promise<unknown>>();
  const exactly = (a: unknown): string => {
    const x = a as { toXDR?: (format?: "base64") => string } | null | undefined;
    if (x && typeof x.toXDR === "function") return x.toXDR("base64");
    return JSON.stringify(a ?? null, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  };
  return new Proxy(server, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      if (typeof prop !== "string" || !SAME_DRAFT_READS.has(prop)) return value.bind(target);
      return (...args: unknown[]): unknown => {
        let key: string;
        try {
          key = `${prop}:${args.map(exactly).join("|")}`;
        } catch {
          return value.apply(target, args);
        }
        const earlier = held.get(key);
        if (earlier) return earlier;
        const asked = value.apply(target, args) as Promise<unknown>;
        held.set(key, asked);
        asked.catch(() => held.delete(key));
        return asked;
      };
    },
  });
}

/** How many more times the command line and the live checks ask a read that the node took and never answered: one, so two asks in all and at most a minute of silence. */
export const RPC_SILENT_RETRIES = 1;

/**
 * Refuse an RPC that serves another network than the one named. An address from `--rpc` is the
 * caller's own choice, and a mainnet question answered by a testnet node (or the reverse) would
 * print the wrong chain's data under the right name.
 */
export async function assertServesNetwork(
  server: { getNetwork(): Promise<{ passphrase: string }> },
  network: NetworkConfig,
): Promise<void> {
  const served = (await server.getNetwork()).passphrase;
  if (served !== network.passphrase) {
    throw new Error(
      `This Soroban RPC serves "${served}", not the ${network.name} (${network.passphrase}). Use an RPC of the ${network.name}. Nothing was read or sent.`,
    );
  }
}

/** HTTP statuses that mean "try again": timeout, too early, rate limit and the gateway and server failures. */
const TRANSIENT_STATUS: ReadonlySet<number> = new Set([408, 425, 429, 500, 502, 503, 504]);

/** Socket and name-resolution codes a flaky connection raises (Node's own, and axios' timeout code). */
const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ECONNABORTED",
]);

/** The words the same failures arrive in when only a message is left, and what the public RPC says when it is briefly overloaded. */
const TRANSIENT_TEXT =
  /preflight queue full|rate limit|too many requests|temporarily unavailable|retry later|(?:status code|answered) (?:408|425|429|500|502|503|504)\b|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed|network error|timeout of \d+ms exceeded/i;

/**
 * True for a failure that a moment later is fine: the public RPC briefly overloaded (JSON-RPC code
 * -32004 or its texts), an HTTP 408, 425, 429, 500, 502, 503 or 504 as axios reports it (by status and
 * by message), a request that outran its own time limit, and a connection that was reset, timed out
 * or could not resolve a name. Anything else,
 * a contract error or a 404 for example, is the real answer and is never repeated.
 */
export function isTransient(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  const { code, message, name, response, cause } = e as {
    code?: unknown;
    name?: unknown;
    message?: unknown;
    response?: { status?: unknown };
    cause?: unknown;
  };
  if (code === -32004) return true;
  // A request that ran past its own time limit (AbortSignal.timeout) is a slow node, not an answer.
  if (name === "TimeoutError") return true;
  if (typeof code === "string" && TRANSIENT_CODES.has(code)) return true;
  if (typeof response?.status === "number" && TRANSIENT_STATUS.has(response.status)) return true;
  if (typeof message === "string" && TRANSIENT_TEXT.test(message)) return true;
  // A node that answers with an empty body makes the SDK's JSON-RPC client throw a TypeError from
  // its own code ("Cannot convert undefined or null to object"): no answer, not a bug of ours.
  if (e instanceof TypeError && /stellar-sdk[\\/].*rpc[\\/]jsonrpc/.test(String(e.stack)))
    return true;
  return cause !== undefined && cause !== e && isTransient(cause);
}

const NOT_FOUND = /account not found/i;
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Methods that only read or simulate: repeating one cannot send anything twice. Sending is never retried. */
const REPEATABLE = new Set([
  "simulateTransaction",
  "_simulateTransaction",
  "prepareTransaction",
  "getLedgerEntries",
  "getTransaction",
  "getTransactions",
  "getEvents",
  "getLatestLedger",
  "getLedgers",
  "getAccount",
  "getFeeStats",
  "getNetwork",
  "getHealth",
]);

/** How many times a read that failed in a way worth repeating is asked again, and the first wait before that (it doubles each time). */
export const RPC_READ_RETRIES = 5;
export const RPC_READ_WAIT_MS = 600;

/** The most time a read spends waiting between its asks when every one fails transiently: 600, 1200, 2400, 4800 and 9600 ms. */
export function rpcRetryWaitMs(waitMs: number = RPC_READ_WAIT_MS): number {
  let total = 0;
  for (let attempt = 0; attempt < RPC_READ_RETRIES; attempt++) total += waitMs * 2 ** attempt;
  return total;
}

/** How long one ask of a read or simulation may go without an answer before it is given up on. */
export const RPC_CALL_TIMEOUT_MS = 30_000;

/** The failure of a read the node took and never answered: one sentence naming the method. Never repeated, and never raised for a send. */
export class RpcDidNotAnswer extends Error {
  constructor(
    readonly method: string,
    readonly seconds: number,
    /** How many times the read was asked before it was given up on. */
    readonly asks = 1,
  ) {
    super(
      `The Soroban RPC did not answer ${method} within ${seconds} seconds${asks > 1 ? ` (asked ${asks} times)` : ""}, so the read was stopped. A read changes nothing; if a transaction was sent just before it, check whether that landed before sending again. Try again, or use another Soroban RPC.`,
    );
    this.name = "RpcDidNotAnswer";
  }
}

/** Wait for one ask of `call`, and give up with `RpcDidNotAnswer` when it outlasts `ms`. */
function answeredWithin<T>(method: string, call: () => Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new RpcDidNotAnswer(method, Math.round(ms / 1000))), ms);
    call().then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/**
 * Retry a transient failure of a read a few times with a growing wait, then give up with the original
 * error. Each ask of a read or simulation is also limited to `callMs` (30 seconds): a node that takes
 * the request and never answers fails the read with one sentence naming the method, instead of
 * keeping the program waiting for good. A send is never limited or repeated here. A node that
 * never answers is asked again only up to `silentRetries` more times (none by default).
 */
export function retryingReads(
  server: rpc.Server,
  waitMs = RPC_READ_WAIT_MS,
  pacing: ReadPacing = {},
  callMs = RPC_CALL_TIMEOUT_MS,
  silentRetries = 0,
): rpc.Server {
  // Each raw ask of a held read has its own limit; the hold between the asks waits on purpose.
  const eachAsk = holdRpcReads(server, {
    ...pacing,
    limit: (method, ask) => answeredWithin(method, ask, callMs),
  });
  return new Proxy(server, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function" || typeof prop !== "string" || !REPEATABLE.has(prop)) {
        return typeof value === "function" ? value.bind(target) : value;
      }
      return async (...args: unknown[]) => {
        let silent = 0;
        for (let attempt = 0; ; attempt++) {
          try {
            return await (eachAsk.has(prop)
              ? value.apply(target, args)
              : answeredWithin(prop, () => value.apply(target, args), callMs));
          } catch (e) {
            // A node that took the read and never answered is asked again only where the caller
            // allows it, a bounded number of times; the last failure then says how often it was asked.
            if (e instanceof RpcDidNotAnswer) {
              if (silent >= silentRetries) {
                throw silent === 0 ? e : new RpcDidNotAnswer(e.method, e.seconds, silent + 1);
              }
              silent++;
              continue;
            }
            // A node that lags behind answers "Account not found" for an account that exists; it is there a
            // moment later. An account that really does not exist costs three short waits before the error.
            const lagging = prop === "getAccount" && attempt < 3 && NOT_FOUND.test(messageOf(e));
            if (!lagging && (attempt >= RPC_READ_RETRIES || !isTransient(e))) {
              throw asServiceFailure(RPC_NAME, e);
            }
            await new Promise((r) => setTimeout(r, waitMs * 2 ** attempt));
          }
        }
      };
    },
  });
}
