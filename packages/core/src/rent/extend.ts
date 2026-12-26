import type { Keypair, rpc } from "@stellar/stellar-sdk";
import { xdr } from "@stellar/stellar-sdk";
import { sha256 } from "../accounts/digest.js";
import { LEDGERS_PER_DAY } from "../accounts/template.js";
import { toHex } from "../bytes.js";
import { mapLimit } from "../concurrency.js";
import type { NetworkConfig } from "../network.js";
import type { TransactionLimits } from "./limits.js";
import {
  type PricedTx,
  PriceRefused,
  packTransactions,
  priceTransaction,
  type SentRentTx,
  sendPlan,
} from "./price.js";
import { type ArchivalSettings, readEntries } from "./ttl.js";
import { dependencyOf, type EntryHealth, ledgersOf } from "./types.js";

/** A refusal about what was asked for, in a sentence a person can act on. */
export class RentRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RentRefused";
  }
}

/**
 * The horizon in ledgers from now. The network keeps an entry for at most `maxEntryTtl` ledgers
 * counting the current one, so the farthest an extension can reach is one ledger less.
 */
export function horizonLedgers(days: number, settings: ArchivalSettings): number {
  if (!Number.isFinite(days) || days <= 0) {
    throw new RentRefused("The horizon must be a number of days above zero.");
  }
  const ledgers = ledgersOf(days);
  const most = settings.maxEntryTtl - 1;
  if (ledgers > most) {
    throw new RentRefused(
      `The network keeps an entry for at most ${settings.maxEntryTtl.toLocaleString("en-US")} ledgers (${Math.floor(most / LEDGERS_PER_DAY)} days from now), so ${days} days is too far. Ask for at most --days ${Math.floor(most / LEDGERS_PER_DAY)}.`,
    );
  }
  return ledgers;
}

/** The short code a person types to confirm a plan: a hash of what it touches and how far. */
export function planCode(kind: "extend" | "restore", keys: readonly string[], horizon = 0): string {
  const text = `${kind}\n${horizon}\n${[...keys].sort().join("\n")}`;
  return toHex(sha256(new TextEncoder().encode(text))).slice(0, 8);
}

export interface ExtendPlan {
  readonly horizonDays: number;
  /** Ledgers from now each touched entry is extended to. */
  readonly extendTo: number;
  /** The entries it extends: live or expiring, more than a day short of the horizon. */
  readonly entries: readonly EntryHealth[];
  /** Entries within a day of the horizon or past it, which are left alone. */
  readonly leftAlone: readonly EntryHealth[];
  /** Entries that are archived or missing: an extension cannot reach them (restore comes first). */
  readonly unreachable: readonly EntryHealth[];
  readonly txs: readonly PricedTx[];
  /** Total price in stroops, resource fees and base fees. */
  readonly total: bigint;
  readonly code: string;
  /** Each entry's own price (key to stroops), when `perEntry` was asked for. */
  readonly perEntry?: Readonly<Record<string, bigint>>;
}

/**
 * What extending to a horizon takes: which entries are short of it, in how many transactions and
 * at what price, both from simulation. Nothing is sent. An entry within a day of the horizon counts
 * as there and is not touched: it was extended to it a few hours ago, and paying again buys those
 * hours only. For a horizon under two days the margin is half the horizon.
 */
export async function planExtend(
  server: rpc.Server,
  network: NetworkConfig,
  entries: readonly EntryHealth[],
  horizonDays: number,
  settings: ArchivalSettings,
  options: {
    readonly perEntry?: boolean;
    /** The network's transaction limits, when the caller has already started reading them. */
    readonly limits?: Promise<TransactionLimits | undefined>;
  } = {},
): Promise<ExtendPlan> {
  const extendTo = horizonLedgers(horizonDays, settings);
  const reachable = entries.filter((e) => e.state === "live" || e.state === "expiring");
  const margin = Math.min(LEDGERS_PER_DAY, Math.floor(extendTo / 2));
  const touched = reachable.filter((e) => (e.ledgersLeft ?? 0) < extendTo - margin);
  // The plan's price and each entry's own price do not depend on each other.
  const [txs, perEntry] = await Promise.all([
    (async () =>
      packTransactions(
        server,
        network,
        { kind: "extend", extendTo },
        touched.map((e) => xdr.LedgerKey.fromXDR(e.keyXdr, "base64")),
        await options.limits,
      ))(),
    options.perEntry ? priceEachExtension(server, network, touched, extendTo) : undefined,
  ]);
  return {
    horizonDays,
    extendTo,
    ...(perEntry ? { perEntry } : {}),
    entries: touched,
    leftAlone: reachable.filter((e) => !touched.includes(e)),
    unreachable: entries.filter((e) => e.state === "archived" || e.state === "missing"),
    txs,
    total: txs.reduce((a, t) => a + t.total, 0n),
    code: planCode(
      "extend",
      touched.map((e) => e.keyXdr),
      extendTo,
    ),
  };
}

/**
 * What extending each entry alone would cost, from one simulation per entry, a few at a time. An
 * entry whose price could not be read is left out. Together they cost more than the plan, which
 * shares the fixed part of a transaction.
 */
export async function priceEachExtension(
  server: rpc.Server,
  network: NetworkConfig,
  entries: readonly EntryHealth[],
  extendTo: number,
): Promise<Record<string, bigint>> {
  const out: Record<string, bigint> = {};
  await mapLimit(entries, 8, async (e) => {
    try {
      const priced = await priceTransaction(server, network, { kind: "extend", extendTo }, [
        xdr.LedgerKey.fromXDR(e.keyXdr, "base64"),
      ]);
      out[e.keyXdr] = priced.total;
    } catch (err) {
      // An entry the network refuses to price alone is shown without a price; a failure to reach it is not that.
      if (!(err instanceof PriceRefused)) throw err;
    }
  });
  return out;
}

export interface ExtendResult {
  readonly hashes: readonly string[];
  readonly feeCharged: bigint;
  /** Every touched entry read again, after the transactions landed. */
  readonly after: readonly EntryHealth[];
  /** Entries that still have less than the horizon left. Empty when the extension did what was asked. */
  readonly short: readonly EntryHealth[];
}

/** Send the plan's transactions, then read the entries again and say which still have less than asked. Testnet only. */
export async function runExtend(
  server: rpc.Server,
  network: NetworkConfig,
  plan: ExtendPlan,
  payer: Keypair,
  onSent?: (sent: SentRentTx, index: number) => void,
): Promise<ExtendResult> {
  const run = await sendPlan(server, network, payer, plan.txs, "extension", onSent);
  const deps = plan.entries.map(dependencyOf);
  const read = await readEntries(server, network, deps);
  // Each entry must now reach as far as the ledger its own transaction landed in plus the horizon.
  const short = read.entries.filter(
    (e) =>
      e.liveUntil === undefined || e.liveUntil < (run.landedAt.get(e.keyXdr) ?? 0) + plan.extendTo,
  );
  return { hashes: run.hashes, feeCharged: run.feeCharged, after: read.entries, short };
}
