import type { Horizon, rpc } from "@stellar/stellar-sdk";
import { BEHIND_PAUSES_MS, type ReadPacing } from "./read-after-write.js";
import { httpStatusOf } from "./service-answer.js";
import { whyText } from "./text.js";

/** The two services that can say whether an account exists; either may be absent. */
export interface AccountReaders {
  readonly horizon?: Pick<Horizon.Server, "loadAccount">;
  readonly rpc?: Pick<rpc.Server, "getAccount">;
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Horizon says there is no such account: its own 404 answer, nothing else. */
function horizonSaysAbsent(e: unknown): boolean {
  const name = (e as { name?: unknown } | undefined)?.name;
  return name === "NotFoundError" || httpStatusOf(e) === 404;
}

/** The Soroban RPC found no ledger entry for the account (the SDK words it "Account not found"). */
const rpcSaysAbsent = (e: unknown): boolean =>
  e instanceof Error && /^Account not found/i.test(e.message);

/** The failure of an account read that neither service could answer, with what each one said. */
export class AccountReadFailed extends Error {
  constructor(address: string, why: readonly string[]) {
    super(
      `Whether the account ${address} exists could not be read, and it is not taken as missing: ${why.join(" ")}`,
    );
    this.name = "AccountReadFailed";
  }
}

/**
 * Whether an account exists. False only when a service really answered that there is no such
 * account (Horizon's 404, or the RPC finding no entry); any other failure of Horizon is made up
 * for by the Soroban RPC, which answers the same question from the ledger itself. When no service
 * can answer, it throws a sentence naming each service and what it said: a failed read is never
 * "does not exist", so nothing is made or funded again on the strength of one.
 */
export async function accountExists(readers: AccountReaders, address: string): Promise<boolean> {
  const why: string[] = [];
  if (readers.horizon) {
    try {
      await readers.horizon.loadAccount(address);
      return true;
    } catch (e) {
      if (horizonSaysAbsent(e)) return false;
      why.push(whyText(e));
    }
  }
  if (readers.rpc) {
    try {
      await readers.rpc.getAccount(address);
      return true;
    } catch (e) {
      if (rpcSaysAbsent(e)) return false;
      why.push(whyText(e));
    }
  }
  throw new AccountReadFailed(
    address,
    why.length > 0 ? why : ["No service is configured to read it from."],
  );
}

/**
 * Wait until an account that was created a moment ago (funded from the faucet) shows. A node that
 * has not yet seen the ledger that made it says "not found" for an account that exists, so it is
 * asked again with the same pauses as any read after a transaction. A service that fails is
 * answered by the other one, and when neither can answer the failure is raised as it is.
 */
export async function accountSeenOnceCreated(
  readers: AccountReaders,
  address: string,
  pacing: ReadPacing = {},
): Promise<void> {
  const pauses = pacing.pausesMs ?? BEHIND_PAUSES_MS;
  const pause = pacing.pause ?? wait;
  for (let asks = 1; ; asks++) {
    if (await accountExists(readers, address)) return;
    const next = pauses[asks - 1];
    if (next === undefined) {
      throw new Error(
        `The network does not show the account ${address} yet, though the faucet said it funded it. It was asked ${asks} times over about ${Math.round(pauses.reduce((a, b) => a + b, 0) / 1000)} seconds. Nothing was sent: try again in a moment.`,
      );
    }
    await pause(next);
  }
}
