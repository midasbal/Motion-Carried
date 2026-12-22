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
import { STORY_NEEDS } from "./story-plan.js";

export type Size = "small" | "standard" | "medium" | "large";

/** Starting balance of each size, in XLM. */
export const SIZE_XLM: Record<Size, number> = {
  small: 50,
  standard: 250,
  medium: 600,
  large: 1700,
};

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
 * What the full run asks its roots for in all, in XLM, and how many roots that takes: the figures
 * the README and AGENTS.md state. plan.test.ts checks both against the needs below, so a set that
 * asks for more cannot leave the text stale.
 */
export const FULL_PLAN_XLM = 10_050;

/** How many roots (one faucet request each) the full run makes: the plan is above one root's ceiling. */
export const FULL_ROOTS = 2;

export type Plan = Record<Size, number>;

const none = (): Plan => ({ small: 0, standard: 0, medium: 0, large: 0 });
const need = (small: number, standard = 0, medium = 0, large = 0): Plan => ({
  small,
  standard,
  medium,
  large,
});

/** Accounts each set asks for, by the name the demo uses. */
export const NEEDS: Readonly<Record<string, Plan>> = {
  transfers: need(5, 1),
  mixed: need(3, 1),
  safe: need(0, 0, 0, 1),
  wallet: need(2, 1),
  proposals: need(1, 0, 1),
  "proposals-classic": need(3),
  "classic-delegate": need(3, 1),
  hardening: need(4, 0, 1),
  batch: need(0, 0, 0, 1),
  pool: need(5, 1),
  cli: need(3, 2),
  payouts: need(10, 1),
  books: need(6, 1),
  artifacts: need(1),
  // The helper key pays for seven payees (2 XLM each), the smart treasury's money (15), two classic
  // treasury accounts (8 and 4) and a bridge treasury (3): 44 XLM and fees, so one small account.
  // The treasuries are created by keys made with `carried key new --fund`, which take one faucet
  // call of their own, counted apart, so their rent extension is paid from that and not from the plan.
  govern: need(1),
  checkfix: need(2),
  // One small account: it becomes the treasury (3 signers, 1.5 XLM of reserve), creates the account
  // that pays the fee-bumps (2 XLM) and keeps the rest for fees.
  authority: need(1),
  // One small account: it becomes the treasury, and from it the two payees' accounts (2 XLM each) are created.
  web: need(1),
  // One small account: it pays the smart treasury's deployment (a few XLM of fees) and funds it with
  // 10 XLM, creates the classic treasury's account (5) and the two payees' accounts (2 each), and
  // pays the fees of the page's execution: about 25 XLM in all.
  // (22 December 2026: rent on the test network cost about six times what it did on 19 December, so a
  // treasury creation took up to about 50 XLM, and the deployer of these two sets gets 150 and they create with --no-extend, since the plan now prices the 90 day extension at today's rent.)
  "web-sign": need(0, 1),
  // One small account: it pays the deployer (30 XLM) that makes and runs the smart treasury, and
  // creates the classic treasury's account (5) and five payees (2 each).
  "web-propose": need(0, 1),
  // One small account: it creates the payee (2 XLM) and the key that executes (20 XLM); the page makes
  // and funds its own paying keys from the faucet, and the faucet funds each new treasury.
  "web-create": need(1),
  // One small account: it creates the deployer (30 XLM, which pays the smart treasury's creation
  // and the execution) and the payee; the faucet funds the treasury itself.
  attend: need(1),
  // One small account: it pays the fresh treasury's creation and the 5 XLM it sends to it, the
  // extension of its entries (about 2 XLM for 60 days), a classic account (2) and a restore when
  // one is archived: well under 50 XLM.
  health: need(1),
  mainnet: need(0),
  // The story run (npm run demo -- --only story): counted by reading story.ts, see story-plan.ts.
  story: STORY_NEEDS,
};

/** Sets that run only when named with --only: their claims already run inside the sets they borrow from. */
export const STANDALONE: readonly string[] = ["story"];

/** The accounts to create for the named sets. An unknown name asks for nothing. */
export function planFor(sets: readonly string[]): Plan {
  const out = none();
  for (const s of sets) {
    const n = NEEDS[s];
    if (!n) continue;
    for (const k of Object.keys(out) as Size[]) out[k] += n[k];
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
export function splitPlan(plan: Plan, ceiling: number = PLAN_CEILING): Plan[] {
  const parts: Plan[] = [none()];
  const used = [0];
  for (const size of ["large", "medium", "standard", "small"] as const) {
    for (let i = 0; i < plan[size]; i++) {
      let at = used.findIndex((u) => u + SIZE_XLM[size] <= ceiling);
      if (at < 0) {
        parts.push(none());
        used.push(0);
        at = parts.length - 1;
      }
      (parts[at] as Plan)[size] += 1;
      used[at] = (used[at] as number) + SIZE_XLM[size];
    }
  }
  return parts;
}

export function planTotal(plan: Plan = PLAN): number {
  return (Object.keys(plan) as Size[]).reduce((sum, k) => sum + plan[k] * SIZE_XLM[k], 0);
}

export const planCount = (plan: Plan): number =>
  (Object.keys(plan) as Size[]).reduce((sum, k) => sum + plan[k], 0);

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
