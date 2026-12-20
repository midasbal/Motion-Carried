import type { Keypair, rpc } from "@stellar/stellar-sdk";
import type { NetworkConfig } from "../network.js";
import { listDependencies } from "./dependencies.js";
import { type ExtendPlan, type ExtendResult, planExtend, runExtend } from "./extend.js";
import { dateOfLedger } from "./health.js";
import type { SentRentTx } from "./price.js";
import { readArchivalSettings, readEntries } from "./ttl.js";
import type { Dependency, EntryHealth } from "./types.js";

/**
 * True for an entry a treasury's creation wrote and nobody else keeps alive: the account's own
 * instance and stored data, the settings its policies keep for it (stored data of the policy
 * contracts) and the batch contract instance when the creation deployed one. Contract code and the
 * instances of the shared policies, verifiers and tokens belong to everyone who uses them.
 */
export function isOwnEntry(d: Dependency, account: string, deployedBatch?: string): boolean {
  if (d.kind === "contract-data") return true;
  return d.kind === "contract-instance" && (d.address === account || d.address === deployedBatch);
}

export interface OwnExtension {
  readonly days: number;
  /** What was asked of the network: the entries below the horizon and the price from simulation. */
  readonly plan: ExtendPlan;
  /** Set when something was sent. */
  readonly result?: ExtendResult;
  /** The shared contracts' entries, with their days left. They are not paid for. */
  readonly shared: readonly EntryHealth[];
  /** The calendar day (UTC) the extended entries reach at the least. */
  readonly until?: string;
}

/**
 * Extend a freshly created treasury's own entries to `days` from now, as the last step of its
 * creation: a new account's instance lives 7 days and its stored data 30, so without this a demo
 * treasury could lapse inside a week. Priced from simulation and sent with the same machinery as
 * `carried extend`. Shared contracts are read and reported, never paid for. Testnet only.
 */
export async function extendOwnEntries(
  server: rpc.Server,
  network: NetworkConfig,
  payer: Keypair,
  account: string,
  options: {
    readonly days: number;
    /** The batch contract the creation deployed, whose instance is the treasury's own. */
    readonly deployedBatch?: string;
    readonly onSent?: (sent: SentRentTx, index: number) => void;
  },
): Promise<OwnExtension> {
  const settings = await readArchivalSettings(server);
  const list = await listDependencies(server, network, account);
  const reading = await readEntries(server, network, list.dependencies);
  const own = reading.entries.filter((e) => isOwnEntry(e, account, options.deployedBatch));
  const shared = reading.entries.filter((e) => !own.includes(e));
  const plan = await planExtend(server, network, own, options.days, settings);
  if (plan.entries.length === 0) return { days: options.days, plan, shared };
  const result = await runExtend(server, network, plan, payer, options.onSent);
  if (result.short.length > 0) {
    throw new Error(
      `The transactions landed but ${result.short.length} entries still have less than ${options.days} days left: ${result.short.map((e) => e.label).join(", ")}.`,
    );
  }
  const ledger = (await server.getLatestLedger()).sequence;
  const least = Math.min(...result.after.map((e) => e.liveUntil ?? Number.POSITIVE_INFINITY));
  return {
    days: options.days,
    plan,
    result,
    shared,
    until: dateOfLedger(least, { ledger, ms: Date.now(), ledgerSeconds: network.ledgerSeconds }),
  };
}
