/**
 * The demo's funding plan, as plain data so a unit test can add it up.
 *
 * `npm run demo` makes one root account from the faucet (10,000 XLM) and creates every other
 * account from it before the checks start. Each set below lists the accounts it takes with
 * `funded(size)`, counted by reading the script (a call inside a loop or a helper counts once per
 * run of that code). The plan is the sum over the sets that are going to run, so `--only` funds
 * just what it needs. A set that asks for more than planned falls back to the faucet, so a wrong
 * count costs a faucet call, never a failed run.
 */
import { PRICE_CAUSE } from "@motion-carried/core";
import { STORY_NEEDS } from "./story-plan.js";

/**
 * `creator` is an account that creates a treasury and keeps its 90 day rent extension (the story,
 * the health set); every other size is for accounts that pay for nothing as costly as that.
 */
export type Size = "small" | "standard" | "medium" | "large" | "creator";

const SIZES: readonly Size[] = ["small", "standard", "medium", "large", "creator"];

/** Starting balance of each size, in XLM, at the prices the plan was first measured at. */
export const SIZE_XLM: Record<Size, number> = {
  small: 50,
  standard: 250,
  medium: 600,
  large: 1700,
  creator: 100,
};

/**
 * How much more the test network charges than when the costs of creating a treasury were measured
 * (core's `measurePriceFactor`): what writing and deploying costs, and what keeping entries longer
 * costs. One of each means the prices of 19 December 2026.
 */
export interface Prices {
  readonly deploy: number;
  readonly rent: number;
}

export const BASELINE_PRICES: Prices = { deploy: 1, rent: 1 };

/**
 * What one treasury creation costs for each unit of the deploy factor, and what its 90 day
 * extension costs for each unit of the rent factor, in XLM. A creation costs about 0.93 XLM for
 * each unit of the deploy factor (the plan printed 167 XLM at a factor of 179.7 on 22 December 2026)
 * and its extension about 9 for each unit of the rent factor (a set that extends again must also hold the fee bid of the next extension, about 11 more); the figures here are those with room
 * for the price to move while a run goes on (it rose by half in the 70 minutes of a full run that
 * day) and for creations with more signers.
 */
export const CREATION_XLM_PER_DEPLOY = 1.6;
export const EXTENSION_XLM_PER_RENT = 20;

/**
 * How many treasury creations an account of each size is made to pay for, besides what it hands
 * out: the small accounts are payees and one-off keys (a set that creates from a small account
 * makes its deployer with `creationXlm` from a larger one), the larger ones are what the sets
 * create their treasuries from.
 */
export const CREATIONS_PER_SIZE: Record<Size, number> = {
  small: 0,
  standard: 2,
  medium: 3,
  large: 4,
  creator: 1,
};

/**
 * The balance an account of this size is made with at these prices: the size's own amount (what it
 * hands out and the fees at the first prices) and, on top of it, what the creations it is made to
 * pay for cost above the first prices, and for a creator the extension too. At the first prices it
 * is the size's own amount; no account is ever made with less than its creations cost.
 */
export function sizeXlm(size: Size, prices: Prices = BASELINE_PRICES): number {
  const creation =
    CREATION_XLM_PER_DEPLOY * Math.max(0, prices.deploy - 1) * CREATIONS_PER_SIZE[size];
  const extension = size === "creator" ? EXTENSION_XLM_PER_RENT * Math.max(0, prices.rent - 1) : 0;
  return SIZE_XLM[size] + Math.ceil(creation + extension);
}

/** What the test network's faucet gives one new account. */
export const FAUCET_GRANT = 10_000;

/** What the root keeps for itself: its own reserve and the fees of the creating transactions. */
export const ROOT_KEEPS = 20;

/**
 * The planning ceiling for ONE root: under the grant, with room for the root's reserve and the fees
 * of the creating transactions (a few hundredths of an XLM). A plan above it is shared among more
 * roots (`splitPlan`), one faucet request each; a root that did come up short would let the last
 * small accounts fall back to the faucet, never fail the run.
 */
export const PLAN_CEILING = 9_600;

/**
 * What the full run asks its roots for in all, at the prices of 19 December 2026 (the first
 * measurement), in XLM, and how many roots that takes: the figures the README and AGENTS.md state.
 * plan.test.ts checks both against the needs below, so a set that asks for more cannot leave the
 * text stale. At higher prices the plan is larger and takes more roots (see `sizeXlm`).
 */
export const FULL_PLAN_XLM = 11_950;
export const FULL_ROOTS = 2;

/** What a key made inside a set needs to create one treasury at these prices (a small account's amount and the creation above the first prices). */
export function creationKeyXlm(prices: Prices = BASELINE_PRICES): number {
  return SIZE_XLM.small + Math.ceil(CREATION_XLM_PER_DEPLOY * Math.max(0, prices.deploy - 1));
}

export type Plan = Record<Size, number>;

const none = (): Plan => ({ small: 0, standard: 0, medium: 0, large: 0, creator: 0 });
const need = (small: number, standard = 0, medium = 0, large = 0, creator = 0): Plan => ({
  small,
  standard,
  medium,
  large,
  creator,
});

/** Accounts each set asks for, by the name the demo uses. */
export const NEEDS: Readonly<Record<string, Plan>> = {
  transfers: need(5, 1),
  mixed: need(3, 1),
  safe: need(0, 0, 0, 1),
  wallet: need(2, 1),
  proposals: need(1, 0, 1),
  "proposals-classic": need(5),
  "classic-delegate": need(3, 1),
  hardening: need(4, 0, 1),
  batch: need(0, 0, 0, 1),
  pool: need(5, 1),
  cli: need(5, 2),
  payouts: need(13, 1),
  books: need(6, 1),
  artifacts: need(1),
  // The helper key pays for seven payees (2 XLM each), the smart treasury's money (15), two classic
  // treasury accounts (8 and 4) and a bridge treasury (3): 44 XLM and the fees of the transfers, which at the prices of 22 December 2026 are XLM each: one standard account.
  // The treasuries are created by keys made with `carried key new --fund`, which take one faucet
  // call of their own, counted apart, so their rent extension is paid from that and not from the plan.
  govern: need(0, 1),
  // One small account: it makes four payees (2 XLM each), funds the first treasury (20 XLM) and the
  // second (5 XLM); the keys of the signers and the strangers come from the faucet, and each treasury's
  // creation is paid by its own faucet key. The orders pay 1 XLM a payment, from the treasuries.
  orders: need(1),
  // One standard account: it creates the key that executes (what a creation costs at the prices measured);
  // the page makes and funds its own paying key from the faucet, and the faucet funds the new treasury.
  "web-govern": need(0, 1),
  // One standard account: it makes the two payees (2 XLM each), the key that executes (what a creation
  // costs at the prices measured) and funds the treasury (5 XLM); the key the creation page makes and
  // the key the page makes for a payment come from the faucet.
  "web-orders": need(0, 1),
  checkfix: need(2),
  // One small account: it becomes the treasury (3 signers, 1.5 XLM of reserve), creates the account
  // that pays the fee-bumps (2 XLM) and keeps the rest for fees.
  authority: need(1),
  // One small account: it becomes the treasury, and from it the two payees' accounts (2 XLM each) are created.
  web: need(1),
  // One small account: it pays the smart treasury's deployment (a few XLM of fees) and funds it with
  // 10 XLM, creates the classic treasury's account (5) and the two payees' accounts (2 each), and
  // pays the fees of the page's execution: about 25 XLM in all.
  // The deployer these two sets make gets what one creation costs at the prices measured (`creationXlm`),
  // and they create with --no-extend, since no claim of theirs is about the extension.
  "web-sign": need(0, 1),
  // One standard account: it makes the walk's payees and the treasury's money, and one creator account makes the
  // key that holds the hostile rule and the deployer; the pages make and fund their own keys from the faucet.
  "web-walk": need(0, 1, 0, 0, 1),
  // One small account: it pays the deployer (30 XLM) that makes and runs the smart treasury, and
  // creates the classic treasury's account (5) and five payees (2 each).
  "web-propose": need(0, 1),
  // One standard account: it creates the payee (2 XLM) and the key that executes (what a creation costs at the prices measured, as its fee bid runs high); the page makes
  // and funds its own paying keys from the faucet, and the faucet funds each new treasury.
  "web-create": need(0, 1),
  // One standard account: it creates the deployer (what one creation costs at the prices measured, which
  // also pays the execution) and the payee; the faucet funds the treasury itself.
  attend: need(0, 1),
  // One small account: it pays the fresh treasury's creation and the 5 XLM it sends to it, the
  // extension of its entries (about 2 XLM for 60 days), a classic account (2) and a restore when
  // one is archived: well under 50 XLM.
  health: need(0, 0, 0, 0, 1),
  mainnet: need(0),
  // Two standard accounts: the payers of a plain and a wrapped creation made side by side (each about 330 XLM at the prices of 22 December 2026); the wrapped one also funds a payee and its treasury.
  "fee-bump": need(0, 2),
  // The story run (npm run demo -- --only story): counted by reading story.ts, see story-plan.ts.
  story: STORY_NEEDS,
};

/** Sets that run only when named with --only: their claims already run inside the sets they borrow from. */
export const STANDALONE: readonly string[] = ["story", "fee-bump"];

/** The accounts to create for the named sets. An unknown name asks for nothing. */
export function planFor(sets: readonly string[]): Plan {
  const out = none();
  for (const s of sets) {
    const n = NEEDS[s];
    if (!n) continue;
    for (const k of SIZES) out[k] += n[k];
  }
  return out;
}

/** The plan for a full run: every set that is not standalone. */
export const PLAN: Plan = planFor(Object.keys(NEEDS).filter((n) => !STANDALONE.includes(n)));

/**
 * Share a plan among as many roots as it takes: each root is made by one faucet request and holds
 * at most `ceiling` XLM of the plan (and keeps its own reserve and fees). Largest accounts first,
 * each into the first root with room, so the roots needed are as few as the sizes allow. The parts
 * add up to the plan exactly; an empty plan still has one (empty) root, as a run always made one.
 */
export function splitPlan(
  plan: Plan,
  ceiling: number = PLAN_CEILING,
  prices: Prices = BASELINE_PRICES,
): Plan[] {
  const parts: Plan[] = [none()];
  const used = [0];
  const bySize = [...SIZES].sort((a, b) => sizeXlm(b, prices) - sizeXlm(a, prices));
  for (const size of bySize) {
    for (let i = 0; i < plan[size]; i++) {
      const cost = sizeXlm(size, prices);
      let at = used.findIndex((u) => u + cost <= ceiling);
      if (at < 0) {
        parts.push(none());
        used.push(0);
        at = parts.length - 1;
      }
      (parts[at] as Plan)[size] += 1;
      used[at] = (used[at] as number) + cost;
    }
  }
  return parts;
}

export function planTotal(plan: Plan = PLAN, prices: Prices = BASELINE_PRICES): number {
  return SIZES.reduce((sum, k) => sum + plan[k] * sizeXlm(k, prices), 0);
}

export const planCount = (plan: Plan): number => SIZES.reduce((sum, k) => sum + plan[k], 0);

/**
 * Submit `items` in one go; if the network rejects the batch (underfunded, a bad operation, a
 * dropped request), split it in halves and try each half, down to single items, which are given
 * up on. `budget` caps the transactions tried in all, so a dead network ends the loop quickly.
 * Returns the items that were accepted. It never throws for a rejection.
 */
export async function submitInHalves<T>(
  items: readonly T[],
  submit: (batch: readonly T[]) => Promise<void>,
  opts: {
    budget: number;
    onReject?: (size: number, e: unknown) => void;
    /** True for a failure after which nothing more is tried (the network did not answer). */
    giveUp?: (e: unknown) => boolean;
  },
): Promise<T[]> {
  const done: T[] = [];
  let budget = opts.budget;
  const go = async (batch: readonly T[]): Promise<void> => {
    if (batch.length === 0 || budget <= 0) return;
    budget--;
    try {
      await submit(batch);
      done.push(...batch);
    } catch (e) {
      opts.onReject?.(batch.length, e);
      if (opts.giveUp?.(e)) budget = 0;
      if (batch.length === 1) return;
      const half = Math.ceil(batch.length / 2);
      await go(batch.slice(0, half));
      await go(batch.slice(half));
    }
  };
  await go(items);
  return done;
}

/**
 * The line the run prints under its header: the two price factors measured, what each size of
 * account is made with at them against the first measurement, and how many roots that takes.
 */
export function priceLine(prices: Prices, plan: Plan, roots: number): string {
  const sizes = SIZES.filter((k) => plan[k] > 0)
    .map((k) => `${k} ${sizeXlm(k, prices)}`)
    .join(", ");
  return `Prices measured: a deployment costs ${prices.deploy} times what the plan was first measured at (19 December 2026), keeping an entry longer ${prices.rent} times. Accounts are made with (XLM): ${sizes}; the plan totals ${planTotal(plan, prices)} XLM (${planTotal(plan)} at the first prices), which takes ${roots} faucet root${roots === 1 ? "" : "s"}.`;
}

/**
 * The sets that need a new smart treasury, created by the product or by its setup code: when the
 * test network's fees put that out of reach they are skipped, and the sets that make none (the
 * classic multisig sets and the read-only ones) go on.
 */
export const NEW_SMART_TREASURY_SETS: readonly string[] = [
  "safe",
  "proposals",
  "classic-delegate",
  "batch",
  "pool",
  "cli",
  "payouts",
  "books",
  "govern",
  "orders",
  "web-govern",
  "web-orders",
  "web-sign",
  "web-walk",
  "web-propose",
  "web-create",
  "attend",
  "health",
  "story",
  "fee-bump",
];

/**
 * The reason a set cannot run at these prices, or undefined when it can: the set needs a new
 * smart treasury and one of its accounts would have to hold more than a faucet root can give.
 */
export function blockedByPrices(set: string, prices: Prices): string | undefined {
  if (!NEW_SMART_TREASURY_SETS.includes(set)) return undefined;
  const need = NEEDS[set];
  if (!need) return undefined;
  const biggest = Math.max(0, ...SIZES.filter((k) => need[k] > 0).map((k) => sizeXlm(k, prices)));
  if (biggest <= PLAN_CEILING) return undefined;
  return `Fees on the test network are about ${Math.round(prices.deploy)} times their usual level, and this set creates a new smart treasury, which would need an account of ${biggest.toLocaleString("en-US")} XLM, more than the ${PLAN_CEILING.toLocaleString("en-US")} XLM one faucet root holds. ${PRICE_CAUSE} Nothing was sent.`;
}
