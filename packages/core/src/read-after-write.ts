import { extractBaseAddress, type Horizon, Keypair, type rpc, xdr } from "@stellar/stellar-sdk";

/**
 * A public endpoint answers from more than one node, and the one asked may not yet hold what a
 * transaction wrote a moment ago. So every transaction seen to have landed raises a floor, and a
 * later read is asked again until its answer is from that ledger or a later one. Only reads are
 * repeated: nothing here sends anything.
 */

/** The pauses between the asks of one read: ten asks over about 26 seconds. */
export const BEHIND_PAUSES_MS: readonly number[] = [
  250, 500, 1000, 2000, 3000, 4000, 5000, 5000, 5000,
];

/** The most time one read waits for a node that is behind: the sum of its pauses. */
export const BEHIND_WAIT_MS: number = BEHIND_PAUSES_MS.reduce((a, b) => a + b, 0);

/** A landed ledger holds reads back this long. A node further behind than that is broken, not late. */
const HOLD_MS = 5 * 60_000;

export interface ReadPacing {
  readonly pausesMs?: readonly number[];
  readonly pause?: (ms: number) => Promise<void>;
  /**
   * Limits one raw ask of the node: it fails with its own sentence when the node does not answer
   * in time. The time limit is on each ask, not on the whole hold, which waits on purpose.
   */
  readonly limit?: <T>(method: string, ask: () => Promise<T>) => Promise<T>;
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The node never answered from as late a ledger as the last transaction landed in. */
export class NodeBehind extends Error {
  readonly answeredAt: number;
  readonly landedAt: number;
  constructor(answeredAt: number, landedAt: number, asks: number, seconds: number) {
    super(
      `The network node is behind: it answered from ledger ${answeredAt}, before ledger ${landedAt} where the last transaction landed. It was asked ${asks} times over about ${seconds} seconds. That transaction stands and nothing was sent again: run the command again in a moment.`,
    );
    this.name = "NodeBehind";
    this.answeredAt = answeredAt;
    this.landedAt = landedAt;
  }
}

const floors = new Map<string, { readonly ledger: number; readonly at: number }>();

function raise(key: string, ledger: number): void {
  const held = floors.get(key);
  if (held && Date.now() - held.at < HOLD_MS && held.ledger >= ledger) return;
  floors.set(key, { ledger, at: Date.now() });
}

function floorOf(key: string): number {
  const held = floors.get(key);
  return held && Date.now() - held.at < HOLD_MS ? held.ledger : 0;
}

async function caughtUp<T>(
  key: string,
  read: () => Promise<T>,
  ledgerOf: (answer: T) => number,
  pacing: ReadPacing,
  method = "read",
): Promise<T> {
  const pauses = pacing.pausesMs ?? BEHIND_PAUSES_MS;
  const pause = pacing.pause ?? wait;
  let waited = 0;
  for (let asks = 1; ; asks++) {
    const floor = floorOf(key);
    const answer = await (pacing.limit ? pacing.limit(method, read) : read());
    if (floor === 0 || ledgerOf(answer) >= floor) return answer;
    const next = pauses[asks - 1];
    if (next === undefined) {
      throw new NodeBehind(ledgerOf(answer), floor, asks, Math.round(waited / 1000));
    }
    waited += next;
    await pause(next);
  }
}

type Raw = (...args: unknown[]) => Promise<Record<string, unknown>>;

/**
 * The reads of the SDK's server that say which ledger they were answered from. Its other reads
 * (an account, a contract's data, a simulation) go through these, so holding them back holds all.
 */
const DATED_READS: readonly [method: string, ledger: string][] = [
  ["_getLedgerEntries", "latestLedger"],
  ["_simulateTransaction", "latestLedger"],
  ["_getLatestLedger", "sequence"],
  ["_getEvents", "latestLedger"],
];

/** The public reads of the SDK's server that go through each raw read above. */
const PUBLIC_OF: Readonly<Record<string, readonly string[]>> = {
  _getLedgerEntries: ["getLedgerEntries", "getAccount"],
  _simulateTransaction: ["simulateTransaction", "_simulateTransaction", "prepareTransaction"],
  _getLatestLedger: ["getLatestLedger"],
  _getEvents: ["getEvents"],
};

/**
 * Make a Soroban RPC handle read only from ledgers at or after the last transaction it saw land.
 * Returns the public reads whose every ask is now limited one by one (see `ReadPacing.limit`): the
 * caller does not also put one clock around the whole hold.
 */
export function holdRpcReads(server: rpc.Server, pacing: ReadPacing = {}): ReadonlySet<string> {
  const methods = server as unknown as Record<string, Raw | undefined>;
  const key = `rpc ${String((server as { serverURL?: unknown }).serverURL)}`;
  const lookup = methods._getTransaction?.bind(server);
  const limited = new Set<string>();
  if (!lookup) return limited;
  methods._getTransaction = async (...args) => {
    const found = await lookup(...args);
    if ((found.status === "SUCCESS" || found.status === "FAILED") && found.ledger !== undefined) {
      raise(key, Number(found.ledger));
    }
    return found;
  };
  for (const [method, field] of DATED_READS) {
    const read = methods[method]?.bind(server);
    if (!read) continue;
    methods[method] = (...args) =>
      caughtUp(
        key,
        () => read(...args),
        (a) => Number(a[field]),
        pacing,
        method.replace(/^_/, ""),
      );
    if (pacing.limit) for (const name of PUBLIC_OF[method] ?? []) limited.add(name);
  }
  // The SDK turns every failure of an account read into "Account not found", which would hide why
  // a node that is behind gave up. Read the entry here so that the reason reaches the caller.
  const account = async (address: string): Promise<unknown> => {
    const ledgerKey = xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(address).xdrPublicKey() }),
    );
    const entry = (await server.getLedgerEntries(ledgerKey)).entries[0]?.val;
    if (entry?.type !== "account") throw new Error(`Account not found: ${address}`);
    return entry.value;
  };
  (methods as Record<string, unknown>).getAccountEntry = account;
  return limited;
}

const horizonKey = (horizon: unknown, account: string): string =>
  `horizon ${String((horizon as { serverURL?: unknown }).serverURL)} ${account}`;

type Submitted = Parameters<Horizon.Server["submitTransaction"]>[0];

/**
 * A classic transaction landed in this ledger: the accounts that paid for it and whose sequence
 * number it used are not to be read from before it. Only those two, because their account entry
 * is certain to have changed.
 */
export function noteClassicLanded(horizon: unknown, tx: Submitted, ledger: number): void {
  const sources =
    "innerTransaction" in tx ? [tx.feeSource, tx.innerTransaction.source] : [tx.source];
  for (const source of sources) raise(horizonKey(horizon, extractBaseAddress(source)), ledger);
}

/** Make a Horizon handle read an account only as it was after the last transaction it sent for it. */
export function holdHorizonReads(horizon: Horizon.Server, pacing: ReadPacing = {}): Horizon.Server {
  const submit = horizon.submitTransaction.bind(horizon);
  const load = horizon.loadAccount.bind(horizon);
  horizon.submitTransaction = async (tx, options) => {
    const answer = await submit(tx, options);
    if (answer.ledger !== undefined) noteClassicLanded(horizon, tx, answer.ledger);
    return answer;
  };
  horizon.loadAccount = (id) =>
    caughtUp(
      horizonKey(horizon, id),
      () => load(id),
      (a) => a.last_modified_ledger,
      pacing,
    );
  return horizon;
}

/** Horizon says there is no such account (a node that has not yet seen the ledger that made it says so too). */
function accountNotFound(e: unknown): boolean {
  const status = (e as { response?: { status?: unknown } } | undefined)?.response?.status;
  return status === 404 || (e instanceof Error && /not found/i.test(e.message));
}

/**
 * Read an account that was created a moment ago (funded from the faucet) as soon as the node shows
 * it. A node that has not yet seen the ledger that made the account answers "not found" for an
 * account that exists; that is a node that is behind, and it is asked again with the same pauses
 * as any read after a transaction. An account that never shows up is reported in one sentence.
 */
export async function loadAccountOnceCreated(
  horizon: Pick<Horizon.Server, "loadAccount">,
  address: string,
  pacing: ReadPacing = {},
): Promise<Awaited<ReturnType<Horizon.Server["loadAccount"]>>> {
  const pauses = pacing.pausesMs ?? BEHIND_PAUSES_MS;
  const pause = pacing.pause ?? wait;
  for (let asks = 1; ; asks++) {
    try {
      return await horizon.loadAccount(address);
    } catch (e) {
      const next = pauses[asks - 1];
      if (!accountNotFound(e)) throw e;
      if (next === undefined) {
        throw new Error(
          `The network node does not show the account ${address} yet, though the faucet said it funded it. It was asked ${asks} times over about ${Math.round(pauses.reduce((a, b) => a + b, 0) / 1000)} seconds. Nothing was sent: try again in a moment.`,
        );
      }
      await pause(next);
    }
  }
}
