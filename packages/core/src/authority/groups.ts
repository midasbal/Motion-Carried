// The arithmetic behind the map: whether a set of signers meets a requirement, who is needed, who is
// enough alone and which smallest groups exist. The facts a team acts on (alone, needed, the fewest)
// are worked out by sums; only the list of example groups is enumerated, and that is capped so a
// large signer set cannot make it run long.
import { need as atLeastOne, reachable } from "../classic/authority.js";
import type { RouteMember } from "./types.js";

/** Example groups kept for a route or a capability. */
export const GROUP_EXAMPLES = 12;
/** Branches the search may visit before it gives up counting. */
const SEARCH_NODES = 200_000;
/** Groups kept in memory so groups of several routes can be merged without repeats. */
const GROUPS_KEPT = 5_000;

/** A way to meet a requirement: signers with their weights and the total that must be reached. */
export interface RouteRequirement {
  readonly members: readonly RouteMember[];
  /** A threshold of 0 still needs one signer of weight above 0, as on a classic account. */
  readonly need: number;
}

/** Members that count for anything: a weight of 0 adds nothing. */
const counting = (r: RouteRequirement): RouteMember[] => r.members.filter((m) => m.weight > 0);

/** Whether the signers `has` says are present add up to the requirement. */
export function reaches(r: RouteRequirement, has: (id: string) => boolean): boolean {
  const sum = counting(r)
    .filter((m) => has(m.id))
    .reduce((n, m) => n + m.weight, 0);
  return reachable(sum, r.need);
}

/** The fewest signers whose weights reach the requirement (heaviest first), or null when none can. */
export function fewestSigners(r: RouteRequirement): number | null {
  const weights = counting(r)
    .map((m) => m.weight)
    .sort((a, b) => b - a);
  let sum = 0;
  for (const [i, w] of weights.entries()) {
    sum += w;
    if (reachable(sum, r.need)) return i + 1;
  }
  return null;
}

export interface SmallestGroups {
  readonly fewest: number | null;
  /** Groups of the fewest size, up to `GROUPS_KEPT`. */
  readonly groups: readonly (readonly string[])[];
  /** How many groups of that size were found; a lower bound unless `exact`. */
  readonly count: number;
  readonly exact: boolean;
}

/**
 * Every group of the fewest size that reaches the requirement. Signers are tried heaviest first and
 * a branch is cut as soon as even the heaviest signers left could not make up the weight.
 */
export function smallestGroups(r: RouteRequirement): SmallestGroups {
  const fewest = fewestSigners(r);
  if (fewest === null) return { fewest, groups: [], count: 0, exact: true };
  const pool = counting(r).sort((a, b) => b.weight - a.weight || a.id.localeCompare(b.id));
  const target = atLeastOne(r.need);
  // The most weight `picks` signers taken from pool[from..] can add up to.
  const best = (from: number, picks: number): number =>
    pool.slice(from, from + picks).reduce((n, m) => n + m.weight, 0);
  const groups: string[][] = [];
  let count = 0;
  let nodes = 0;
  let capped = false;
  const pick: string[] = [];
  const walk = (from: number, sum: number): void => {
    if (capped) return;
    nodes += 1;
    if (nodes > SEARCH_NODES) {
      capped = true;
      return;
    }
    const left = fewest - pick.length;
    if (left === 0) {
      if (sum >= target) {
        count += 1;
        if (groups.length < GROUPS_KEPT) groups.push([...pick]);
      }
      return;
    }
    if (pool.length - from < left || sum + best(from, left) < target) return;
    for (let i = from; i < pool.length; i++) {
      const m = pool[i] as RouteMember;
      pick.push(m.id);
      walk(i + 1, sum + m.weight);
      pick.pop();
      if (capped) return;
    }
  };
  walk(0, 0);
  return { fewest, groups, count, exact: !capped && groups.length === count };
}

export interface MergedGroups {
  readonly fewest: number | null;
  readonly groups: readonly (readonly string[])[];
  readonly count: number;
  readonly exact: boolean;
}

/** The smallest groups over several routes: only the routes that reach the overall fewest contribute. */
export function mergeGroups(routes: readonly RouteRequirement[]): MergedGroups {
  const each = routes.map(smallestGroups).filter((g) => g.fewest !== null);
  if (each.length === 0) return { fewest: null, groups: [], count: 0, exact: true };
  const fewest = Math.min(...each.map((g) => g.fewest as number));
  const level = each.filter((g) => g.fewest === fewest);
  if (level.length === 1) {
    const only = level[0] as SmallestGroups;
    return { fewest, groups: only.groups, count: only.count, exact: only.exact };
  }
  const seen = new Map<string, readonly string[]>();
  for (const g of level) {
    for (const group of g.groups) seen.set([...group].sort().join("\n"), group);
  }
  const exact = level.every((g) => g.exact);
  return {
    fewest,
    groups: [...seen.values()],
    count: exact ? seen.size : Math.max(seen.size, ...level.map((g) => g.count)),
    exact,
  };
}

/** Signers that appear in a requirement and count for something. */
export const countingIds = (r: RouteRequirement): string[] => counting(r).map((m) => m.id);
