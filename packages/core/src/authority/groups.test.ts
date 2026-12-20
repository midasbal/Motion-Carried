import assert from "node:assert/strict";
import { test } from "node:test";
import { need } from "../classic/authority.js";
import { capabilityOf, completeRoute, holdersOf, type RouteSeed } from "./facts.js";
import {
  fewestSigners,
  GROUP_EXAMPLES,
  mergeGroups,
  type RouteRequirement,
  reaches,
  smallestGroups,
} from "./groups.js";
import type { AuthorityRoute, MapSigner } from "./types.js";

const req = (weights: number[], needed: number): RouteRequirement => ({
  members: weights.map((weight, i) => ({ id: `k${i}`, weight })),
  need: needed,
});

const seedOf = (r: RouteRequirement, id = "r"): RouteSeed => ({
  id,
  title: id,
  status: "usable",
  requirement: "",
  need: r.need,
  unit: "weight",
  members: r.members,
  validUntil: null,
  grants: ["x"],
  notes: [],
});

const signersOf = (r: RouteRequirement): MapSigner[] =>
  r.members.map((m) => ({ id: m.id, label: m.id, kind: "key", canApprove: true }));

/** Facts by sums, for a route of these weights. */
function facts(r: RouteRequirement): { route: AuthorityRoute; stops: string[]; alone: string[] } {
  const holders = holdersOf(signersOf(r));
  const route = completeRoute(seedOf(r), holders);
  const cap = capabilityOf({ id: "x", title: "x", kind: "payments" }, [route], holders);
  return { route, stops: [...cap.lossStopsKeys], alone: [...cap.aloneKeys] };
}

/** The same facts by trying every subset of signers. */
function brute(r: RouteRequirement): {
  fewest: number | null;
  count: number;
  stops: string[];
  alone: string[];
} {
  const n = r.members.length;
  const meets = (mask: number): boolean =>
    reaches(r, (id) => (mask & (1 << Number(id.slice(1)))) !== 0);
  const all = (1 << n) - 1;
  let fewest: number | null = null;
  const sizes = new Map<number, number>();
  for (let mask = 0; mask <= all; mask++) {
    if (!meets(mask)) continue;
    const size = mask.toString(2).replace(/0/g, "").length;
    sizes.set(size, (sizes.get(size) ?? 0) + 1);
    if (fewest === null || size < fewest) fewest = size;
  }
  const ids = r.members.filter((m) => m.weight > 0).map((m) => m.id);
  return {
    fewest,
    count: fewest === null ? 0 : (sizes.get(fewest) as number),
    stops: ids.filter((id) => !meets(all & ~(1 << Number(id.slice(1))))),
    alone: ids.filter((id) => meets(1 << Number(id.slice(1)))),
  };
}

test("the facts worked out by sums agree with trying every subset of signers", () => {
  let seed = 7;
  const next = (to: number): number => {
    seed = (seed * 1103515245 + 12345) % 2 ** 31;
    return seed % to;
  };
  for (let round = 0; round < 150; round++) {
    const weights = Array.from({ length: 1 + next(7) }, () => next(4));
    const total = weights.reduce((a, b) => a + b, 0);
    const r = req(weights, next(total + 2));
    const want = brute(r);
    const got = facts(r);
    const label = JSON.stringify({ weights, need: r.need });
    assert.equal(fewestSigners(r), want.fewest, label);
    assert.equal(got.route.fewest, want.fewest, label);
    assert.equal(got.route.groupCount, want.count, label);
    assert.deepEqual(got.alone.sort(), want.alone.sort(), label);
    assert.deepEqual(got.stops.sort(), want.stops.sort(), label);
  }
});

test("a threshold of zero still needs one signer of weight above zero", () => {
  assert.equal(fewestSigners(req([0, 2], 0)), 1);
  assert.equal(fewestSigners(req([0, 0], 0)), null);
  assert.equal(need(0), 1);
});

test("weights 3, 2, 1, 1 with a requirement of 5: the fewest is two, and who is needed", () => {
  const r = req([3, 2, 1, 1], 5);
  assert.equal(fewestSigners(r), 2);
  const found = smallestGroups(r);
  assert.deepEqual(found.groups, [["k0", "k1"]]);
  const { stops, alone } = facts(r);
  assert.deepEqual(stops, ["k0"]);
  assert.deepEqual(alone, []);
});

test("a large signer set is capped: the count is a lower bound and the search ends", () => {
  const r = req(
    Array.from({ length: 30 }, () => 1),
    15,
  );
  const found = smallestGroups(r);
  assert.equal(found.fewest, 15);
  assert.equal(found.exact, false);
  assert.ok(found.count > 0 && found.groups.length <= 5000);
  assert.equal(facts(r).route.groups.length, GROUP_EXAMPLES);
});

test("groups of several routes merge without repeats and only the fewest size counts", () => {
  const a = req([1, 1, 1], 2);
  const b: RouteRequirement = {
    members: [
      { id: "k2", weight: 1 },
      { id: "k3", weight: 1 },
    ],
    need: 2,
  };
  const merged = mergeGroups([a, b]);
  assert.equal(merged.fewest, 2);
  assert.equal(merged.count, 4);
  assert.equal(merged.exact, true);
  const bigger = mergeGroups([a, req([1, 1, 1, 1], 3)]);
  assert.equal(bigger.fewest, 2);
  assert.equal(bigger.count, 3);
});
