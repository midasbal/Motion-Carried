import type { Plan } from "./plan.js";

/**
 * The accounts the story takes with `funded()`, counted by reading story.ts: ONE small account.
 * It signs as one of the smart treasury's three keys, pays the fees of every execute, and creates
 * everything else the story needs (the three payees and the classic account) in one transaction.
 * The 50 XLM cover the 29 XLM of that (6 for the payees, 8 for the classic account, 15 for the treasury) and the fees. story-plan.test.ts counts the calls in the source.
 */
export const STORY_NEEDS: Plan = { small: 1, standard: 0, medium: 0, large: 0 };

export interface StoryFacts {
  /** Seconds from the first faucet call to the end of the last claim. */
  readonly seconds: number;
  /** Seconds the planned accounts took to create, before the first claim. */
  readonly prefundSeconds: number;
  /** Faucet calls: one for the root, the planned accounts that fell back to it, and the `carried key new --fund` calls. */
  readonly faucet: { readonly fallbacks: number; readonly direct: number };
  /** Whether the independent Rust digest check is built here. */
  readonly rustBuilt: boolean;
}

const minutes = (secs: number): string => `${Math.floor(secs / 60)} min ${secs % 60} s`;

/** The lines printed above the story's table: what it cost to run and what it needed. */
export function storyHeader(f: StoryFacts): string[] {
  const calls = 1 + f.faucet.fallbacks + f.faucet.direct;
  const parts = [
    "1 for the root account",
    ...(f.faucet.direct ? [`${f.faucet.direct} for \`carried key new --fund\``] : []),
    ...(f.faucet.fallbacks ? [`${f.faucet.fallbacks} for accounts the plan did not cover`] : []),
  ];
  return [
    `Run time: ${minutes(Math.round(f.seconds))} from the first faucet call to the last claim (${Math.round(f.prefundSeconds)} s of it creating the planned accounts).`,
    `Faucet calls: ${calls} (${parts.join(", ")}).`,
    "Two parts run at the same time after one shared setup: the smart treasury (create, refuse, pay out, a lying pool, books, audit pack) and a classic 2 of 3 treasury; the table lists the smart part first.",
    "Needs: Node 22 and internet access (testnet to sign and send, mainnet read only). Nothing else is installed or configured: no browser, database, hosted pool, wallet or secret.",
    `Rust is optional: only the independent digest check uses it, and it is ${f.rustBuilt ? "built here, so that check ran" : "not built here, so that check is reported as SKIP"}.`,
  ];
}
