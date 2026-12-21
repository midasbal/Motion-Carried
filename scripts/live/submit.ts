import {
  chooseMarketFee,
  NetworkBusy,
  type SendPacing,
  submitRetrying,
} from "@motion-carried/core";

/**
 * Sending a classic transaction from a live script, and being honest about what happened to it.
 * Horizon can drop the connection or time out after it accepted the transaction, so an error
 * without result codes does not mean "rejected": the transaction's own hash is looked up until it
 * has landed or can no longer land, and only then is the outcome called unknown. An unknown outcome
 * is never answered by sending again.
 */

/** The network refused the transaction: it did not land and will not. */
export class ClassicRejected extends Error {
  constructor(readonly codes: string) {
    super(`rejected by the network: ${codes}`);
    this.name = "ClassicRejected";
  }
}

/** No answer, and the hash could not be found afterwards: it may or may not have landed. */
export class ClassicOutcomeUnknown extends Error {
  constructor(
    readonly hash: string,
    readonly seconds: number,
  ) {
    super(`outcome unknown after ${seconds} s: ${hash}`);
    this.name = "ClassicOutcomeUnknown";
  }
}

/** The part of a Horizon server this file uses, so a unit test can stand in for the network. */
export interface ClassicHorizon {
  submitTransaction(tx: never): Promise<{ hash: string; ledger: number }>;
  transactions(): {
    transaction(hash: string): {
      call(): Promise<{ successful: boolean; ledger_attr?: number }>;
    };
  };
}

export interface LandingOptions {
  /** How long to look for the transaction after an answer without result codes (default 120 s: as long as it can still land). */
  readonly waitSeconds?: number;
  readonly pollMs?: number;
  /** The pauses between sends of a transaction the network answered "busy, not accepted" (see `submitRetrying`). */
  readonly pacing?: SendPacing;
}

const LAND_WAIT_SECONDS = 120;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const resultCodes = (e: unknown): unknown =>
  (e as { response?: { data?: { extras?: { result_codes?: unknown } } } }).response?.data?.extras
    ?.result_codes;

const statusOf = (e: unknown): number | undefined =>
  (e as { response?: { status?: number } }).response?.status;

/**
 * Submit a classic transaction. Horizon's result codes make a refusal (it never landed). An error
 * without them (a timeout, a 5xx, a dropped connection) leaves the outcome open: the hash is
 * looked up every two seconds until the wait is over. Returns the hash and ledger of a transaction
 * that landed successfully; throws ClassicRejected, or ClassicOutcomeUnknown when it cannot say.
 */
export async function submitClassic(
  horizon: ClassicHorizon,
  tx: { hash(): Uint8Array },
  opts: LandingOptions = {},
): Promise<{ hash: string; ledger: number }> {
  const hash = Buffer.from(tx.hash()).toString("hex");
  try {
    return await submitRetrying(horizon as never, tx as never, opts.pacing);
  } catch (e) {
    // Still busy after every try: the network took nothing, so nothing is open and nothing landed.
    if (e instanceof NetworkBusy) throw new ClassicRejected(e.message);
    const codes = resultCodes(e);
    if (codes) throw new ClassicRejected(JSON.stringify(codes));
    // A 4xx without codes is a malformed request, not an open outcome.
    const status = statusOf(e);
    if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429)
      throw new ClassicRejected(e instanceof Error ? e.message : String(e));
    return awaitLanding(horizon, hash, opts);
  }
}

async function awaitLanding(
  horizon: ClassicHorizon,
  hash: string,
  opts: LandingOptions,
): Promise<{ hash: string; ledger: number }> {
  const seconds = opts.waitSeconds ?? LAND_WAIT_SECONDS;
  const pollMs = opts.pollMs ?? 2000;
  const end = Date.now() + seconds * 1000;
  for (;;) {
    // A 404 means "not on the ledger yet", and so does a lookup that fails for a moment.
    const found = await horizon
      .transactions()
      .transaction(hash)
      .call()
      .catch(() => undefined);
    if (found) {
      if (!found.successful) throw new ClassicRejected(`the transaction ${hash} landed and failed`);
      return { hash, ledger: found.ledger_attr ?? 0 };
    }
    if (Date.now() >= end) throw new ClassicOutcomeUnknown(hash, seconds);
    await sleep(pollMs);
  }
}

/**
 * The fee per operation of the account-creating setup transactions: never below `floor`, and
 * following the network's recent 90th percentile (core's market rule, capped) when it is busy. The
 * network charges only what a ledger needs, so a higher bid costs nothing in quiet times.
 */
export async function setupFee(
  horizon: Parameters<typeof chooseMarketFee>[0],
  floor = 1000,
): Promise<string> {
  const market = Number((await chooseMarketFee(horizon)).baseFee);
  return String(Math.max(floor, market));
}
