import type { FeeBumpTransaction, Horizon, rpc, Transaction } from "@stellar/stellar-sdk";
import { assertSigningPassphrase } from "./network.js";

/** The network did not accept the transaction, so nothing was sent and sending again is safe. */
export class SubmissionRefused extends Error {
  constructor(detail: string) {
    super(`Submission refused: ${detail}`);
    this.name = "SubmissionRefused";
  }
}

/** The network answered "try again later" on every try: it never took the transaction. */
export class NetworkBusy extends SubmissionRefused {
  readonly tries: number;
  constructor(tries: number) {
    super(
      `the network is busy and did not take it. Nothing was sent; try again shortly. It was tried ${tries} time${tries === 1 ? "" : "s"}.`,
    );
    this.name = "NetworkBusy";
    this.tries = tries;
  }
}

/** The pauses between the tries of one send: five tries in about 22 seconds. */
export const SEND_PAUSES_MS: readonly number[] = [2000, 4000, 8000, 8000];

export interface SendPacing {
  /** The pause before each further try; the number of pauses is the number of retries. Defaults to `SEND_PAUSES_MS`. */
  readonly pausesMs?: readonly number[];
  /** Waits between two tries. Defaults to a real timer; a test passes one that returns at once. */
  readonly pause?: (ms: number) => Promise<void>;
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const BUSY = Symbol("busy");

/**
 * Run `attempt` until it answers with something other than busy, pausing between tries, at most
 * once more than there are pauses. A busy answer means the network did not accept the transaction,
 * so sending the same signed bytes again cannot pay twice: one hash lands once.
 */
async function untilNotBusy<T>(
  attempt: () => Promise<T | typeof BUSY>,
  pacing: SendPacing,
): Promise<T> {
  const pauses = pacing.pausesMs ?? SEND_PAUSES_MS;
  const pause = pacing.pause ?? wait;
  for (let tries = 1; ; tries++) {
    const answer = await attempt();
    if (answer !== BUSY) return answer;
    const next = pauses[tries - 1];
    if (next === undefined) throw new NetworkBusy(tries);
    await pause(next);
  }
}

/**
 * Send a signed Soroban transaction. Only the answer TRY_AGAIN_LATER is retried, with the same
 * signed transaction each time; every other answer, accepted or refused, is returned for the caller
 * to judge. After the last try it throws `NetworkBusy`.
 */
export function sendRetrying(
  server: Pick<rpc.Server, "sendTransaction">,
  tx: Transaction | FeeBumpTransaction,
  pacing: SendPacing = {},
): Promise<rpc.Api.SendTransactionResponse> {
  assertSigningPassphrase(tx.networkPassphrase);
  return untilNotBusy(async () => {
    const sent = await server.sendTransaction(tx);
    return sent.status === "TRY_AGAIN_LATER" ? BUSY : sent;
  }, pacing);
}

/**
 * Horizon's clear "busy, not accepted" answers: the server is over capacity (503) or the caller is
 * rate limited (429), both refused before the transaction was looked at. A timeout (504, 408), a
 * dropped connection and every other answer are not clear and stay unknown outcomes.
 */
export function isHorizonBusy(e: unknown): boolean {
  const response = (e as { response?: { status?: number; data?: { type?: unknown } } }).response;
  if (response?.status === 429) return true;
  const type = response?.data?.type;
  return (
    response?.status === 503 &&
    typeof type === "string" &&
    /(server_over_capacity|try_again_later)$/.test(type)
  );
}

/**
 * Submit a classic transaction (or a fee bump) to Horizon. Only a busy answer (`isHorizonBusy`) is
 * retried, with the same signed transaction; any other error is thrown as it came, so the caller's
 * handling of a refusal or a lost answer is unchanged. After the last try it throws `NetworkBusy`.
 */
export function submitRetrying(
  horizon: Pick<Horizon.Server, "submitTransaction">,
  tx: Parameters<Horizon.Server["submitTransaction"]>[0],
  pacing: SendPacing = {},
): Promise<Horizon.HorizonApi.SubmitTransactionResponse> {
  assertSigningPassphrase(tx.networkPassphrase);
  return untilNotBusy(async () => {
    try {
      return await horizon.submitTransaction(tx);
    } catch (e) {
      if (isHorizonBusy(e)) return BUSY;
      throw e;
    }
  }, pacing);
}
