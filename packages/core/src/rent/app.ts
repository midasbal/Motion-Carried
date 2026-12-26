import type { rpc } from "@stellar/stellar-sdk";
import { spendableStroops } from "../accounts/create-plan.js";
import type { NetworkConfig } from "../network.js";
import { listDependencies } from "./dependencies.js";
import type { ExtendPlan } from "./extend.js";
import { stroopsText } from "./health.js";
import { priceText } from "./render.js";
import type { RestorePlan } from "./restore.js";
import { type ArchivalSettings, readArchivalSettings, readEntries } from "./ttl.js";
import { daysText, type EntryHealth } from "./types.js";

/**
 * What the command line and the web app both need to show and check around a rent plan: the entries
 * of a contract and where each stands, the plan as the person reads it before anything is sent, and
 * whether the paying account can carry it. Kept in one place so a page never words a price or a
 * plan differently from `carried extend` and `carried restore`.
 */

/** The entries of a contract or treasury and where each stands, with the network's settings. */
export async function readRentSubject(
  server: rpc.Server,
  network: NetworkConfig,
  address: string,
  tokens: readonly string[] = [],
): Promise<{
  entries: readonly EntryHealth[];
  ledger: number;
  settings: ArchivalSettings;
  smart: boolean;
  notes: readonly string[];
}> {
  const list = await listDependencies(server, network, address, { tokens });
  const reading = await readEntries(server, network, list.dependencies);
  return {
    entries: reading.entries,
    ledger: reading.ledger,
    settings: await readArchivalSettings(server),
    smart: list.smart,
    notes: list.notes,
  };
}

/** One entry as a line of a plan. */
export function planEntryLine(e: EntryHealth): string {
  const left = e.daysLeft === undefined ? "archived" : `${daysText(e.daysLeft)} days left`;
  return `  ${e.label.padEnd(52)} ${left.padEnd(18)} ${e.address ?? e.codeHash ?? ""}`;
}

/** What the plan needs on hand, said once in a plan screen. */
export const needsOnHand = (mostCharged: bigint): string =>
  `On hand: the payer needs up to ${priceText(mostCharged)} to submit it (the fee bid; the unused part is refunded).`;

const transactionsText = (n: number): string => `${n} ${n === 1 ? "transaction" : "transactions"}`;

/** The extend plan as shown before anything is sent: the price first. */
export function extendPlanText(
  p: ExtendPlan,
  subject: string,
  payer: string,
  mostCharged: bigint,
): string {
  return [
    `Extend ${subject} to ${p.horizonDays} days (plan code ${p.code})`,
    "",
    `Price: ${priceText(p.total)} in ${transactionsText(p.txs.length)}, from simulation (the network refunds what is not used).`,
    ...(p.txs.length > 1
      ? p.txs.map(
          (t, i) => `  transaction ${i + 1}: ${t.keys.length} entries, ${priceText(t.total)}`,
        )
      : []),
    `Paid by: ${payer}. Anyone can extend any entry: the treasury's owners do not have to approve, and the payer only pays the rent.`,
    needsOnHand(mostCharged),
    "",
    `Entries to extend (${p.entries.length}):`,
    ...p.entries.map(planEntryLine),
    ...(p.leftAlone.length > 0
      ? [
          "",
          `Left alone (${p.leftAlone.length}): each is already within a day of ${p.horizonDays} days or past it.`,
          ...p.leftAlone.map(planEntryLine),
        ]
      : []),
    ...(p.unreachable.length > 0
      ? [
          "",
          `NOT reachable (${p.unreachable.length}): archived or missing entries cannot be extended; restore them first with carried restore.`,
        ]
      : []),
  ].join("\n");
}

/** The restore plan as shown before anything is sent: the price first. */
export function restorePlanText(
  p: RestorePlan,
  what: string,
  payer: string,
  days: number,
  mostCharged: bigint,
): string {
  return [
    `Restore ${what} (plan code ${p.code})`,
    "",
    `Price: ${priceText(p.total)} in ${transactionsText(p.txs.length)}, from simulation (the network refunds what is not used).`,
    ...(p.txs.length > 1
      ? p.txs.map(
          (t, i) => `  transaction ${i + 1}: ${t.keys.length} entries, ${priceText(t.total)}`,
        )
      : []),
    `Paid by: ${payer}. Anyone can restore an entry: no approval of the treasury's owners is needed, the payer only pays.`,
    needsOnHand(mostCharged),
    `A restored entry gets the network's minimum time to live, ${days.toFixed(0)} days; extend it afterwards with carried extend.`,
    "",
    `Archived entries to restore (${p.entries.length}):`,
    ...p.entries.map(planEntryLine),
  ].join("\n");
}

/**
 * The sentence that says why a paying account cannot carry a plan, or undefined when it can. The
 * network checks the payer's balance against what each transaction bids, which is more than the
 * price, so that is what has to be on hand; the unused part is refunded.
 */
export function payerShortfall(
  account: Parameters<typeof spendableStroops>[0],
  price: bigint,
  mostCharged: bigint,
): string | undefined {
  const spendable = spendableStroops(account);
  if (spendable >= mostCharged) return undefined;
  return `The paying account can spend ${stroopsText(spendable < 0n ? 0n : spendable)} (its balance after the reserve). The plan costs ${priceText(price)}, and the network needs up to ${priceText(mostCharged)} on hand to take it (the fee bid; what is not used is refunded). Fund the account and run the same command again. Nothing was sent.`;
}
