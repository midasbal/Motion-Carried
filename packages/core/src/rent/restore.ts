import type { Keypair, rpc } from "@stellar/stellar-sdk";
import { xdr } from "@stellar/stellar-sdk";
import type { NetworkConfig } from "../network.js";
import { planCode } from "./extend.js";
import { type PricedTx, packTransactions, type SentRentTx, sendPlan } from "./price.js";
import { type ArchivalSettings, readEntries } from "./ttl.js";
import { daysOf, dependencyOf, type EntryHealth } from "./types.js";

export interface RestorePlan {
  /** The archived entries, and nothing else. */
  readonly entries: readonly EntryHealth[];
  readonly txs: readonly PricedTx[];
  readonly total: bigint;
  readonly code: string;
}

/** What restoring the archived entries among these takes, from simulation. Nothing is sent. */
export async function planRestore(
  server: rpc.Server,
  network: NetworkConfig,
  entries: readonly EntryHealth[],
): Promise<RestorePlan> {
  const archived = entries.filter((e) => e.state === "archived");
  const txs = await packTransactions(
    server,
    network,
    { kind: "restore" },
    archived.map((e) => xdr.LedgerKey.fromXDR(e.keyXdr, "base64")),
  );
  return {
    entries: archived,
    txs,
    total: txs.reduce((a, t) => a + t.total, 0n),
    code: planCode(
      "restore",
      archived.map((e) => e.keyXdr),
    ),
  };
}

export interface RestoreResult {
  readonly hashes: readonly string[];
  readonly feeCharged: bigint;
  readonly after: readonly EntryHealth[];
  /** Entries that are still not live after the restore. Empty when it did what was asked. */
  readonly stillArchived: readonly EntryHealth[];
  /** The days a restored entry has left, as the network set it. */
  readonly daysAfter: number | undefined;
}

/** Send the plan's restore transactions, then read the entries again. Testnet only. */
export async function runRestore(
  server: rpc.Server,
  network: NetworkConfig,
  plan: RestorePlan,
  payer: Keypair,
  onSent?: (sent: SentRentTx, index: number) => void,
): Promise<RestoreResult> {
  const run = await sendPlan(server, network, payer, plan.txs, "restore", onSent);
  const deps = plan.entries.map(dependencyOf);
  const read = await readEntries(server, network, deps);
  const live = read.entries.filter((e) => e.liveUntil !== undefined);
  const days = live.map((e) => e.daysLeft).filter((d): d is number => d !== undefined);
  return {
    hashes: run.hashes,
    feeCharged: run.feeCharged,
    after: read.entries,
    stillArchived: read.entries.filter((e) => e.state === "archived" || e.state === "missing"),
    daysAfter: days.length > 0 ? Math.min(...days) : undefined,
  };
}

/** The settings are part of the plan's story: a restored entry gets the network's minimum persistent TTL. */
export const restoredDays = (settings: ArchivalSettings): number =>
  daysOf(settings.minPersistentTtl);
