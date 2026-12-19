import type { Keypair, rpc } from "@stellar/stellar-sdk";
import { xdr } from "@stellar/stellar-sdk";
import { sha256 } from "../accounts/digest.js";
import { toHex } from "../bytes.js";
import type { NetworkConfig } from "../network.js";
import {
  type PricedTx,
  packTransactions,
  priceTransaction,
  type SentRentTx,
  sendPriced,
} from "./price.js";
import { type ArchivalSettings, readEntries } from "./ttl.js";
import { type Dependency, type EntryHealth, ledgersOf } from "./types.js";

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
      `The network keeps an entry for at most ${settings.maxEntryTtl.toLocaleString("en-US")} ledgers (${Math.floor(most / 17_280)} days from now), so ${days} days is too far. Ask for at most --days ${Math.floor(most / 17_280)}.`,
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
  /** The entries it extends: live or expiring, with less than the horizon left. */
  readonly entries: readonly EntryHealth[];
  /** Entries that already have at least the horizon left and are left alone. */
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
 * What extending to a horizon takes: which entries have less than the horizon left, in how many
 * transactions and at what price, both from simulation. Nothing is sent. Entries with at least the
 * horizon left are not touched.
 */
export async function planExtend(
  server: rpc.Server,
  network: NetworkConfig,
  entries: readonly EntryHealth[],
  horizonDays: number,
  settings: ArchivalSettings,
  options: { readonly perEntry?: boolean } = {},
): Promise<ExtendPlan> {
  const extendTo = horizonLedgers(horizonDays, settings);
  const reachable = entries.filter((e) => e.state === "live" || e.state === "expiring");
  const touched = reachable.filter((e) => (e.ledgersLeft ?? 0) < extendTo);
  const txs = await packTransactions(
    server,
    network,
    { kind: "extend", extendTo },
    touched.map((e) => xdr.LedgerKey.fromXDR(e.keyXdr, "base64")),
  );
  const perEntry = options.perEntry
    ? await priceEachExtension(server, network, touched, extendTo)
    : undefined;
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
  for (let i = 0; i < entries.length; i += 4) {
    await Promise.all(
      entries.slice(i, i + 4).map(async (e) => {
        try {
          const priced = await priceTransaction(server, network, { kind: "extend", extendTo }, [
            xdr.LedgerKey.fromXDR(e.keyXdr, "base64"),
          ]);
          out[e.keyXdr] = priced.total;
        } catch {
          // an entry that cannot be priced alone is shown without a price
        }
      }),
    );
  }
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
  const hashes: string[] = [];
  let fee = 0n;
  const landedAt = new Map<string, number>();
  for (const [i, tx] of plan.txs.entries()) {
    const sent = await sendPriced(server, network, payer, tx);
    if (sent.outcome.status !== "SUCCESS") {
      throw new Error(
        `An extension failed on the network (${sent.outcome.hash}). ${hashes.length} of ${plan.txs.length} transactions landed before it.`,
      );
    }
    hashes.push(sent.outcome.hash);
    fee += sent.feeCharged ?? 0n;
    for (const k of tx.keys) landedAt.set(k, sent.outcome.ledger);
    onSent?.(sent, i);
  }
  const deps: Dependency[] = plan.entries.map(({ state: _s, ...d }) => d as Dependency);
  const read = await readEntries(server, network, deps);
  // Each entry must now reach as far as the ledger its own transaction landed in plus the horizon.
  const short = read.entries.filter(
    (e) => e.liveUntil === undefined || e.liveUntil < (landedAt.get(e.keyXdr) ?? 0) + plan.extendTo,
  );
  return { hashes, feeCharged: fee, after: read.entries, short };
}
