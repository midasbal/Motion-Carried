import { projectRules, ruleUnusable } from "./decode-governance.js";
import type { Effect } from "./decode-support.js";
import { isGovernanceScope, type RuleView } from "./rules.js";

/** The changes one chunk of a governance proposal makes to the rules, as its own decode reads them. */
export interface ChunkEffects {
  /** The chunk's place in the proposal, counted from zero. */
  readonly index: number;
  readonly effects: readonly Effect[];
}

/** The most chunks whose every order is tried; a longer proposal says the order was not checked. */
export const MAX_ORDERED_CHUNKS = 6;

const nameOf = (r: RuleView): string => `rule ${r.id} "${r.name}"`;

/** Why the rules left by some changes are not a state to stand in, or undefined when they are. */
function unsafeAfter(
  before: readonly RuleView[],
  after: readonly RuleView[],
  removed: ReadonlySet<number>,
  ledger: number,
  account: string,
): string | undefined {
  const usable = (r: RuleView): boolean =>
    ruleUnusable(r, ledger, isGovernanceScope(r.scope, account) ? account : undefined) ===
    undefined;
  for (const b of before) {
    if (removed.has(b.id) || !usable(b)) continue;
    const now = after.find((r) => r.id === b.id);
    if (!now) return `${nameOf(b)} would be gone`;
    const why = ruleUnusable(
      now,
      ledger,
      isGovernanceScope(now.scope, account) ? account : undefined,
    );
    if (why) return `${nameOf(now)} could not authorize anything (${why})`;
  }
  const govBefore = before.some((r) => isGovernanceScope(r.scope, account) && usable(r));
  const govAfter = after.some((r) => isGovernanceScope(r.scope, account) && usable(r));
  if (govBefore && !govAfter) {
    return "no rule could authorize calls to the treasury itself, so its signers, rules and policies could never be changed again";
  }
  return undefined;
}

/**
 * The chunks of a governance proposal that would leave the treasury in a state nobody planned if
 * they ran before the chunks that come first. The plan puts its chunks in an order in which every
 * state between them is safe, but the chain does not enforce that order: each chunk is its own
 * signed authorization, so whoever holds the approvals can send any chunk first, by other tools than
 * this product (which runs them in order). Every order, and every part of the chunks run in any
 * order, is tried on the rules as they are now; a chunk is named when it is the one that leaves an
 * unsafe state while a chunk that comes before it has not run. The text says what goes wrong.
 *
 * Chunks that do not change rules are left out. With more than `MAX_ORDERED_CHUNKS` chunks every
 * order cannot be tried, so every chunk after the first is named with a text that says so.
 */
export function outOfOrderRisks(
  chunks: readonly ChunkEffects[],
  rules: readonly RuleView[],
  ledger: number,
  account: string,
): Map<number, string> {
  const risks = new Map<number, string>();
  const pending = chunks.filter((c) => c.effects.length > 0);
  if (pending.length < 2) return risks;
  if (pending.length > MAX_ORDERED_CHUNKS) {
    for (const c of pending.slice(1)) {
      risks.set(
        c.index,
        `this proposal has ${pending.length} chunks that change the rules, too many to try every order; the chain does not enforce their order`,
      );
    }
    return risks;
  }
  const removed = new Set(
    pending.flatMap((c) => c.effects.flatMap((e) => (e.kind === "remove-rule" ? [e.ruleId] : []))),
  );
  const earlierOf = (c: ChunkEffects): number[] =>
    pending.filter((x) => x.index < c.index).map((x) => x.index);
  const walk = (ran: readonly ChunkEffects[], rest: readonly ChunkEffects[]): void => {
    for (const next of rest) {
      const now = [...ran, next];
      const missing = earlierOf(next).filter((i) => !now.some((x) => x.index === i));
      const keep = rest.filter((x) => x !== next);
      if (missing.length > 0 && !risks.has(next.index)) {
        const after = projectRules(
          rules,
          now.flatMap((x) => x.effects),
        );
        const problem = unsafeAfter(rules, after, removed, ledger, account);
        if (problem) {
          risks.set(
            next.index,
            `run before chunk${missing.length === 1 ? "" : "s"} ${missing.map((i) => i + 1).join(", ")}, it leaves the treasury where ${problem}`,
          );
        }
      }
      walk(now, keep);
    }
  };
  walk([], pending);
  return risks;
}
