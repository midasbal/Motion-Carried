import type { DigestState } from "./digest-build.js";
import type { Plan } from "./plan.js";

/**
 * The accounts the story takes with `funded()`, counted by reading story.ts: ONE large account (1,700 XLM).
 * It signs as one of the smart treasury's three keys, pays the fees of every execute, and creates
 * everything else the story needs (the three payees and the classic account) in one transaction.
 * The 1,700 XLM cover the 29 XLM of that (6 for the payees, 8 for the classic account, 15 for the treasury), the rent of the treasury's 90 day extension (about 120 XLM at the test network's rent price of 22 December 2026, paid by the same key because the story creates with the default; it was about 2 XLM on 19 December) and the creation's own fees (about 50 XLM at that price). A plan estimate of about 240 XLM for the creation with a backup key is what the account is checked against, so a 250 XLM account is not enough. story-plan.test.ts counts the calls in the source.
 */
export const STORY_NEEDS: Plan = { small: 0, standard: 0, medium: 0, large: 1 };

/** What the story's one funded key hands out, in XLM (see above); the rest of its 1,700 XLM pays the creation's fees and deployments. */
export const STORY_SPENDS_XLM = { payees: 6, classicAccount: 8, treasury: 15, rent: 120 } as const;

export interface StoryFacts {
  /** Seconds from the first faucet call to the end of the last claim. */
  readonly seconds: number;
  /** Seconds the planned accounts took to create, before the first claim. */
  readonly prefundSeconds: number;
  /** Faucet calls: one for the root, the planned accounts that fell back to it, and the `carried key new --fund` calls. */
  readonly faucet: { readonly fallbacks: number; readonly direct: number };
  /** The independent Rust digest check: built here or not, why not, and how long this run's build took. */
  readonly digest: DigestState;
  /** Claims skipped because a tool they need is missing here. */
  readonly toolSkips: number;
  /** The commit the pool says it was built from, when it says (a pool started from this checkout may not). */
  readonly poolBuild?: string | undefined;
}

const minutes = (secs: number): string => `${Math.floor(secs / 60)} min ${secs % 60} s`;

/** One line for every run's header: how many claims could not run for lack of a tool. */
export const toolingLine = (skips: number): string =>
  skips === 0
    ? "No claim was skipped for a missing tool."
    : `${skips} claim${skips === 1 ? " was" : "s were"} skipped because a tool is missing here (listed under Skipped).`;

/** The lines printed above the story's table: what it cost to run and what it needed. */
export function storyHeader(f: StoryFacts): string[] {
  const calls = 1 + f.faucet.fallbacks + f.faucet.direct;
  const parts = [
    "1 for the root account",
    ...(f.faucet.direct ? [`${f.faucet.direct} for \`carried key new --fund\``] : []),
    ...(f.faucet.fallbacks ? [`${f.faucet.fallbacks} for accounts the plan did not cover`] : []),
  ];
  const build =
    f.digest.built && f.digest.seconds
      ? ` The first-time build of the digest check (${f.digest.seconds} s) is not counted.`
      : "";
  return [
    `Run time: ${minutes(Math.round(f.seconds))} from the first faucet call to the last claim (${Math.round(f.prefundSeconds)} s of it creating the planned accounts).${build}`,
    `Faucet calls: ${calls} (${parts.join(", ")}).`,
    "Two parts run at the same time after one shared setup: the smart treasury (create, refuse, pay out, a lying pool, books, audit pack) and a classic 2 of 3 treasury; the table lists the smart part first.",
    "Needs: Node 22 and internet access (testnet to sign and send, mainnet read only). Nothing else is installed or configured: no browser, database, hosted pool, wallet or secret.",
    `Rust is optional: only the independent digest check uses it, and it is ${f.digest.built ? "built here, so that check ran" : `not built here (${f.digest.reason ?? "no reason given"}), so that check is reported as SKIP`}.`,
    toolingLine(f.toolSkips),
    f.poolBuild
      ? `The pool in this run reports build ${f.poolBuild}.`
      : "The pool in this run was started from this checkout and reports no build id.",
  ];
}
