import { Horizon, Keypair } from "@stellar/stellar-sdk";
import { assertSigningAllowed, type NetworkConfig } from "./network.js";
import { holdHorizonReads } from "./read-after-write.js";

/** What the faucet is asked: how long one request may take, how often it is asked and how long it waits between tries. */
export interface FaucetOptions {
  readonly timeoutMs?: number;
  readonly attempts?: number;
  readonly waitMs?: number;
  /** Called before each new try with what went wrong. */
  readonly onRetry?: (reason: string) => void;
  /** For tests: the function that makes the request. */
  readonly fetch?: typeof fetch;
}

/** The faucet statuses that mean "ask again": it is overloaded or a gateway in front of it failed. */
const FAUCET_RETRY_STATUS: ReadonlySet<number> = new Set([408, 425, 429, 500, 502, 503, 504]);

/**
 * Ask the test network's faucet to create and fund an account. A request that outruns its time
 * limit, a dropped connection and the statuses of an overloaded faucet are asked again (this
 * only ever creates one new account, so asking twice cannot move money twice); an answer such as
 * "this account exists" is final, except after a try that got no answer, when it means the
 * earlier try worked. Testnet only.
 */
export async function fundFromFriendbot(
  network: NetworkConfig,
  address: string,
  opts: FaucetOptions = {},
): Promise<void> {
  assertSigningAllowed(network);
  if (!network.friendbotUrl) throw new Error("This network has no faucet");
  const attempts = opts.attempts ?? 4;
  const ask = opts.fetch ?? fetch;
  let last = "";
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await ask(`${network.friendbotUrl}/?addr=${encodeURIComponent(address)}`, {
        signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
      });
      if (res.ok) return;
      last = `HTTP ${res.status}`;
      // An earlier try that timed out may have made the account after all: "already exists" on a later try is a success.
      if (i > 0 && res.status === 400 && /op_already_exists|already exists/i.test(await res.text()))
        return;
      if (!FAUCET_RETRY_STATUS.has(res.status)) break;
    } catch (e) {
      last = e instanceof Error ? e.message : String(e);
    }
    if (i < attempts - 1) {
      opts.onRetry?.(last);
      await new Promise((r) => setTimeout(r, (opts.waitMs ?? 1500) * (i + 1)));
    }
  }
  throw new Error(`The test network's faucet did not fund ${address} (${last}).`);
}

/** Create a fresh random key and fund it from Friendbot. Testnet only; the key lives in memory. */
export async function newFundedKeypair(
  network: NetworkConfig,
  opts: FaucetOptions = {},
): Promise<Keypair> {
  const kp = Keypair.random();
  await fundFromFriendbot(network, kp.publicKey(), opts);
  return kp;
}

/**
 * How long one Horizon request may sit without an answer, in milliseconds. In Node the SDK's HTTP
 * client applies this as an idle timer on the connection, not a limit on the whole request: a server
 * that keeps sending a few bytes can hold a request longer. The SDK's own default is no limit at all.
 */
export const HORIZON_TIMEOUT_MS = 30_000;

export function createHorizon(network: NetworkConfig): Horizon.Server {
  const server = new Horizon.Server(network.horizonUrl);
  server.httpClient.defaults.timeout = HORIZON_TIMEOUT_MS;
  // A request that ran past the limit fails with one sentence, in words every caller already treats
  // as "the network did not answer" (a read fails closed; a send is never repeated by this).
  server.httpClient.interceptors.response.use(
    (answer) => answer,
    (e: unknown) => {
      const { code, message } = (e ?? {}) as { code?: unknown; message?: unknown };
      if (
        code === "ECONNABORTED" ||
        (typeof message === "string" && /timeout of \d+ms/.test(message))
      ) {
        throw Object.assign(
          new Error(
            `The network's Horizon service did not answer within ${HORIZON_TIMEOUT_MS / 1000} seconds (timeout of ${HORIZON_TIMEOUT_MS}ms exceeded), so nothing was read from it.`,
          ),
          { code: "ECONNABORTED", cause: e },
        );
      }
      throw e;
    },
  );
  return holdHorizonReads(server);
}

/**
 * A public account that exists on testnet. It only supplies the source of read-only simulations
 * and recording runs, which need an account that exists but never sign anything.
 */
export const TESTNET_READ_SOURCE = "GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR";
