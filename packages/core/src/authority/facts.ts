// From routes to the facts a team needs: for each capability the smallest groups, the single keys
// that can act alone and the keys whose loss stops it, then the same turned around per key.
import {
  countingIds,
  GROUP_EXAMPLES,
  mergeGroups,
  type RouteRequirement,
  reaches,
  smallestGroups,
} from "./groups.js";
import type {
  AuthorityCapability,
  AuthorityCapabilityKind,
  AuthorityKeyFact,
  AuthorityRoute,
  MapSigner,
} from "./types.js";

/** The signers that are one key with the given one: itself, and every slot the same G address stands for. */
export type Holders = (id: string) => ReadonlySet<string>;

export function holdersOf(signers: readonly MapSigner[]): Holders {
  const byAddress = new Map<string, string[]>();
  for (const s of signers) {
    if (s.address === undefined) continue;
    byAddress.set(s.address, [...(byAddress.get(s.address) ?? []), s.id]);
  }
  const address = new Map(signers.map((s) => [s.id, s.address]));
  return (id) => {
    const a = address.get(id);
    return new Set(a === undefined ? [id] : (byAddress.get(a) ?? [id]));
  };
}

/** A route before its facts are worked out. */
export type RouteSeed = Omit<
  AuthorityRoute,
  "fewest" | "groups" | "groupCount" | "groupsExact" | "aloneKeys"
>;

/** A route as the arithmetic reads it; a route that cannot be read asks for more than anyone can give. */
export const requirementOf = (r: Pick<AuthorityRoute, "members" | "need">): RouteRequirement => ({
  members: r.members,
  need: r.need ?? Number.POSITIVE_INFINITY,
});

/** The signers whose key alone, with every slot it holds, meets the requirement. */
function aloneIn(req: RouteRequirement, holders: Holders): string[] {
  return countingIds(req).filter((id) => {
    const mine = holders(id);
    return reaches(req, (x) => mine.has(x));
  });
}

/** Work out the groups and the single keys of one route. A route that cannot be used has none. */
export function completeRoute(seed: RouteSeed, holders: Holders): AuthorityRoute {
  if (seed.status !== "usable" || seed.need === null) {
    return { ...seed, fewest: null, groups: [], groupCount: 0, groupsExact: true, aloneKeys: [] };
  }
  const req = requirementOf(seed);
  const smallest = smallestGroups(req);
  return {
    ...seed,
    fewest: smallest.fewest,
    groups: smallest.groups.slice(0, GROUP_EXAMPLES),
    groupCount: smallest.count,
    groupsExact: smallest.exact,
    aloneKeys: aloneIn(req, holders),
  };
}

export interface CapabilitySeed {
  readonly id: string;
  readonly title: string;
  readonly kind: AuthorityCapabilityKind;
}

/** The facts of one capability over the routes that grant it. */
export function capabilityOf(
  seed: CapabilitySeed,
  granting: readonly AuthorityRoute[],
  holders: Holders,
): AuthorityCapability {
  const usable = granting.filter((r) => r.status === "usable" && r.need !== null);
  const reqs = usable.map(requirementOf);
  const merged = mergeGroups(reqs);
  const candidates = [...new Set(reqs.flatMap(countingIds))];
  const lossStopsKeys = candidates.filter((id) => {
    const lost = holders(id);
    return reqs.every((r) => !reaches(r, (x) => !lost.has(x)));
  });
  return {
    id: seed.id,
    title: seed.title,
    kind: seed.kind,
    routes: granting.map((r) => r.id),
    unlimited: seed.kind === "move-token" && usable.some((r) => r.limit === undefined),
    complete: granting.every((r) => r.status !== "unknown"),
    possible: usable.length > 0,
    fewest: merged.fewest,
    groups: merged.groups.slice(0, GROUP_EXAMPLES),
    groupCount: merged.count,
    groupsExact: merged.exact,
    aloneKeys: [...new Set(usable.flatMap((r) => r.aloneKeys))],
    lossStopsKeys,
  };
}

/** The capabilities each signer matters for, from a list of signer ids per capability. */
export function keyFacts(
  signers: readonly MapSigner[],
  capabilities: readonly AuthorityCapability[],
  pick: (c: AuthorityCapability) => readonly string[],
): AuthorityKeyFact[] {
  return signers
    .map((s) => ({
      id: s.id,
      label: s.label,
      capabilities: capabilities.filter((c) => pick(c).includes(s.id)).map((c) => c.id),
    }))
    .filter((k) => k.capabilities.length > 0);
}
