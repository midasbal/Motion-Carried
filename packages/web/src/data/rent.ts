import {
  checkTypedId,
  maxFeeOf as coreMaxFeeOf,
  planExtend as corePlanExtend,
  planRestore as corePlanRestore,
  readRentSubject as coreReadRentSubject,
  readTreasuryHealth as coreReadTreasuryHealth,
  renderTreasuryHealth as coreRenderTreasuryHealth,
  runExtend as coreRunExtend,
  runRestore as coreRunRestore,
  DEFAULT_HORIZON_DAYS,
  daysText,
  type ExtendPlan,
  extendPlanText,
  payerShortfall,
  plain as plainLine,
  priceText,
  RentRefused,
  RentStopped,
  type RestorePlan,
  restoredDays,
  restorePlanText,
  stroopsText,
} from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import type { AppEnv } from "./env.js";
import { pageKeyFor, pageKeyReads, pageKeyRefusal } from "./execute.js";

/** What the rent page shows of a contract before anything is asked: where each entry stands, and what can be done. */
export interface RentView {
  readonly address: string;
  /** The same words as `carried health` and the treasury page's Rent section. */
  readonly health: string;
  /** How many entries are archived (their rent ran out); a restore brings them back. */
  readonly archived: number;
  /** Why this page can only read, or undefined when it can send. */
  readonly readOnly: string | undefined;
  /** The command that does the same from a terminal, for a person who cannot send from here. */
  readonly command: string;
}

/** Text for a page with its own line breaks kept and every control character made visible. */
const plain = (s: string): string => plainLine(s, { keep: "\n" });

const COMMAND_NOTE =
  "This page reads only on the main network. To extend or restore there, use the command line with your own key: carried extend ADDRESS --network mainnet --rpc URL --key NAME, and carried restore ADDRESS --network mainnet --rpc URL --key NAME.";

/** A smart treasury or any contract address, else a refusal in one sentence. */
export function rentSubject(text: string): { address: string } | { problem: string } {
  const address = text.trim();
  if (StrKey.isValidContract(address)) return { address };
  if (StrKey.isValidEd25519PublicKey(address)) {
    return {
      problem: "A classic account has no rent: there is nothing to extend or restore.",
    };
  }
  return {
    problem: "Give a contract address (it starts with C): a treasury or a shared contract.",
  };
}

function readerOf(app: AppEnv) {
  const rpc = app.readers.rpc;
  if (!rpc)
    throw new Error(`The ${app.network.name} has no Soroban RPC to read a contract through.`);
  return rpc;
}

export async function loadRent(app: AppEnv, address: string): Promise<RentView> {
  const rpc = readerOf(app);
  const [health, subject] = await Promise.all([
    rentCore.readTreasuryHealth(app.readers, app.network, address),
    rentCore.readRentSubject(rpc, app.network, address),
  ]);
  const refusal = app.network.name === "testnet" ? pageKeyRefusal(app) : COMMAND_NOTE;
  return {
    address,
    health: plain(rentCore.renderTreasuryHealth(health, "rent-page")),
    archived: subject.entries.filter((e) => e.state === "archived").length,
    readOnly: refusal === undefined ? undefined : plain(refusal),
    command: `carried extend ${address} --key NAME`,
  };
}

/** What the person is shown before anything is sent: the plan in the words of the command line, its price and its code. */
export interface RentPlan {
  readonly kind: "extend" | "restore";
  readonly address: string;
  /** The plan and its price, as `carried extend` or `carried restore` prints it. */
  readonly text: string;
  readonly code: string;
  readonly price: string;
  readonly entries: readonly string[];
  readonly horizonDays?: number;
  /** What it said when there is nothing to do. */
  readonly nothing?: string;
  readonly mostCharged: bigint;
  readonly extendPlan?: ExtendPlan;
  readonly restorePlan?: RestorePlan;
}

/**
 * The core functions this module calls, in one object so a test can hand each a canned answer and
 * see how the page words the result. Nothing else changes them.
 */
export const rentCore = {
  planExtend: corePlanExtend,
  planRestore: corePlanRestore,
  readRentSubject: coreReadRentSubject,
  readTreasuryHealth: coreReadTreasuryHealth,
  renderTreasuryHealth: coreRenderTreasuryHealth,
  runExtend: coreRunExtend,
  runRestore: coreRunRestore,
  maxFeeOf: coreMaxFeeOf,
};

const PAYER = "a key made in this page after you confirm, funded from the test network's faucet";

/** The extend plan to a horizon the person chose. Nothing is sent. */
export async function planRentExtend(
  app: AppEnv,
  address: string,
  days: number,
): Promise<RentPlan> {
  const rpc = readerOf(app);
  if (!Number.isFinite(days) || days <= 0) throw new Error("Give a number of days above zero.");
  const read = await rentCore.readRentSubject(rpc, app.network, address);
  let plan: ExtendPlan;
  try {
    plan = await rentCore.planExtend(rpc, app.network, read.entries, days, read.settings);
  } catch (e) {
    if (e instanceof RentRefused) throw new Error(e.message.replaceAll("--days ", "days: "));
    throw e;
  }
  if (plan.entries.length === 0) {
    const left = plan.leftAlone.length;
    const unreachable = plan.unreachable.length;
    return {
      kind: "extend",
      address,
      text: "",
      code: plan.code,
      price: priceText(0n),
      entries: [],
      horizonDays: days,
      nothing: plain(
        `Nothing to extend: every live entry of ${address} is already within a day of ${days} days or past it${left > 0 ? ` (${left} left alone)` : ""}. Nothing was sent.${unreachable > 0 ? ` ${unreachable} archived or missing entries cannot be extended: restore them first.` : ""}`,
      ),
      mostCharged: 0n,
    };
  }
  const mostCharged = await rentCore.maxFeeOf(rpc, plan.txs);
  return {
    kind: "extend",
    address,
    text: plain(extendPlanText(plan, address, PAYER, mostCharged)),
    code: plan.code,
    price: priceText(plan.total),
    entries: plan.entries.map((e) => e.label),
    horizonDays: days,
    mostCharged,
    extendPlan: plan,
  };
}

/** The restore plan for the archived entries of a contract. Nothing is sent. */
export async function planRentRestore(app: AppEnv, address: string): Promise<RentPlan> {
  const rpc = readerOf(app);
  const read = await rentCore.readRentSubject(rpc, app.network, address);
  const plan = await rentCore.planRestore(rpc, app.network, read.entries);
  if (plan.entries.length === 0) {
    const live = read.entries.filter((e) => e.daysLeft !== undefined);
    const least = live.length > 0 ? Math.min(...live.map((e) => e.daysLeft as number)) : undefined;
    return {
      kind: "restore",
      address,
      text: "",
      code: plan.code,
      price: priceText(0n),
      entries: [],
      nothing: `Nothing is archived${least === undefined ? "" : `: every entry is live, the earliest has ${daysText(least)} days left`}. Nothing was sent.`,
      mostCharged: 0n,
    };
  }
  const mostCharged = await rentCore.maxFeeOf(rpc, plan.txs);
  return {
    kind: "restore",
    address,
    text: plain(restorePlanText(plan, address, PAYER, restoredDays(read.settings), mostCharged)),
    code: plan.code,
    price: priceText(plan.total),
    entries: plan.entries.map((e) => e.label),
    mostCharged,
    restorePlan: plan,
  };
}

/** The sentence a person types back names what is confirmed: entries, horizon and price. */
export function rentConfirmation(plan: RentPlan): string {
  const entries = `${plan.entries.length} ${plan.entries.length === 1 ? "entry" : "entries"}`;
  return plan.kind === "extend"
    ? `Extend ${entries} of ${plan.address} to ${plan.horizonDays} days for ${plan.price}`
    : `Restore ${entries} of ${plan.address} for ${plan.price}`;
}

export interface RentDone {
  /** What was sent and what the chain shows now, in plain lines. */
  readonly lines: readonly string[];
  readonly hashes: readonly string[];
  readonly fee: bigint;
  /** The days the entries have left after, read from the chain again. */
  readonly daysAfter: number | undefined;
  /** More entries became archived once the first ones were back (an instance names its code). */
  readonly moreArchived: number;
}

const explorer = (hash: string): string => `https://stellar.expert/explorer/testnet/tx/${hash}`;

/**
 * What a page says when a run of several transactions stopped part of the way. The command line tells
 * its reader to run the command again; a page has no command, so it says what landed (with the links)
 * and that the plan is gone: the next plan is read from the chain again and holds only what is left.
 */
export function rentStopText(e: RentStopped): string {
  const landed =
    e.hashes.length === 0
      ? "none of its transactions landed"
      : `${e.hashes.length} of ${e.total} transactions landed (${e.hashes.map(explorer).join(", ")})`;
  const unknown =
    e.unknown === undefined
      ? ""
      : ` The result of ${explorer(e.unknown)} is not known: it may still land, so look at it before asking for a new plan.`;
  return `The ${e.what} stopped: ${landed}. ${e.why}${unknown} Nothing more was sent. The plan was dropped so it cannot be sent again as it was: ask for the plan again, which reads the entries from the chain and prices only what is still needed.`;
}

/**
 * Send a confirmed plan. The code is typed back first; the paying key is made only now, funded from the
 * faucet once and never a signer or stored. After the last transaction the entries are read again
 * and the new time left is said from the chain.
 */
export async function sendRent(
  app: AppEnv,
  plan: RentPlan,
  typed: string,
  note: (line: string) => void = () => undefined,
): Promise<RentDone> {
  const refused = pageKeyRefusal(app);
  if (refused) throw new Error(refused);
  if (!checkTypedId({ token: plan.code }, typed)) {
    throw new Error(`The code does not match. Type ${plan.code} to confirm. Nothing was sent.`);
  }
  const rpc = readerOf(app);
  const key = await pageKeyFor(app.network, note, undefined, pageKeyReads(app.readers));
  const horizon = app.readers.horizon;
  if (horizon) {
    // The key was just funded from the faucet; the balance check is made when Horizon can show it.
    // Horizon failing is not a reason to stop (the network itself refuses a short payer, and says so).
    const account = await horizon.loadAccount(key.publicKey()).catch(() => undefined);
    const short =
      account === undefined
        ? undefined
        : payerShortfall(
            account as unknown as Parameters<typeof payerShortfall>[0],
            plan.extendPlan?.total ?? plan.restorePlan?.total ?? 0n,
            plan.mostCharged,
          );
    if (short !== undefined) throw new Error(short);
  }
  const sent: string[] = [];
  const onSent = (s: { outcome: { hash: string } }, i: number): void => {
    sent.push(s.outcome.hash);
    note(`Sent transaction ${i + 1}: ${explorer(s.outcome.hash)}`);
  };
  try {
    return await sendPlanned(app, plan, rpc, key, onSent);
  } catch (e) {
    throw e instanceof RentStopped ? new Error(rentStopText(e), { cause: e }) : e;
  }
}

async function sendPlanned(
  app: AppEnv,
  plan: RentPlan,
  rpc: ReturnType<typeof readerOf>,
  key: Awaited<ReturnType<typeof pageKeyFor>>,
  onSent: (s: { outcome: { hash: string } }, i: number) => void,
): Promise<RentDone> {
  if (plan.kind === "extend" && plan.extendPlan) {
    const result = await rentCore.runExtend(rpc, app.network, plan.extendPlan, key, onSent);
    const days = result.after.map((e) => e.daysLeft ?? 0);
    const least = days.length > 0 ? Math.min(...days) : 0;
    if (result.short.length > 0) {
      throw new Error(
        `The transactions landed (${result.hashes.join(", ")}) but ${result.short.length} entries still have less than ${plan.horizonDays} days left: ${result.short.map((e) => e.label).join(", ")}. Read the page again to see them.`,
      );
    }
    return {
      lines: [
        `Extended ${plan.extendPlan.entries.length} entries in ${result.hashes.length} ${result.hashes.length === 1 ? "transaction" : "transactions"}; the network charged ${priceText(result.feeCharged)}.`,
        ...result.hashes.map(explorer),
        `New horizon: every extended entry now has at least ${daysText(least)} days left (asked for ${plan.horizonDays}).`,
      ],
      hashes: result.hashes,
      fee: result.feeCharged,
      daysAfter: least,
      moreArchived: 0,
    };
  }
  if (plan.kind === "restore" && plan.restorePlan) {
    const result = await rentCore.runRestore(rpc, app.network, plan.restorePlan, key, onSent);
    if (result.stillArchived.length > 0) {
      throw new Error(
        `The transactions landed (${result.hashes.join(", ")}) but ${result.stillArchived.length} entries are still not live: ${result.stillArchived.map((e) => e.label).join(", ")}.`,
      );
    }
    const again = await rentCore.readRentSubject(rpc, app.network, plan.address);
    const more = again.entries.filter((e) => e.state === "archived").length;
    return {
      lines: [
        `Restored ${plan.restorePlan.entries.length} entries in ${result.hashes.length} ${result.hashes.length === 1 ? "transaction" : "transactions"}; the network charged ${priceText(result.feeCharged)}.`,
        ...result.hashes.map(explorer),
        `Every restored entry is live again with ${daysText(result.daysAfter ?? 0)} days left (the network's minimum is ${restoredDays(again.settings).toFixed(0)} days). Extend them next.`,
        ...(more > 0
          ? [
              `${more} more entries are archived now that the rest could be read: ask for the restore plan again.`,
            ]
          : []),
      ],
      hashes: result.hashes,
      fee: result.feeCharged,
      daysAfter: result.daysAfter,
      moreArchived: more,
    };
  }
  throw new Error("There is nothing in this plan to send.");
}

export { DEFAULT_HORIZON_DAYS, stroopsText };
