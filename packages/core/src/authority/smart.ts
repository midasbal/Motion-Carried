// The authority map of a smart treasury: for each context rule what it can authorize, who approves
// and how many, then the capabilities those rules add up to. A rule is judged by the same tests the
// product uses elsewhere (`ruleUnusable`, `approvalsRequired`, `weightedRequirement`); a policy it
// cannot read makes the rule unknown, never a guess.

import { StrKey } from "@stellar/stellar-sdk";
import { ruleUnusable } from "../accounts/decode-governance.js";
import { signerConcern, tokenAmount, tokenText } from "../accounts/decode-support.js";
import { formatUnits } from "../accounts/headroom.js";
import { addressesBehind, peopleBehind, type SignerSlot } from "../accounts/one-person.js";
import { isEd25519Verifier, pinnedContract } from "../accounts/registry.js";
import {
  approvalsRequired,
  hasLimit,
  isGovernanceScope,
  type RuleView,
  requirementText,
  ruleLabel,
  type Scope,
  weightedRequirement,
} from "../accounts/rules.js";
import { signerLabelChecked } from "../accounts/signer-label.js";
import { type SignerRef, signerId } from "../accounts/signers.js";
import { approxTime } from "../format.js";
import { ordersOf, spendingPowerText, stateText } from "../orders/describe.js";
import type { OrderState } from "../orders/terms.js";
import type { SmartState } from "../proposals/revalidate.js";
import {
  type CapabilitySeed,
  capabilityOf,
  completeRoute,
  type Holders,
  holdersOf,
  keyFacts,
  type RouteSeed,
} from "./facts.js";
import { reaches } from "./groups.js";
import type {
  AuthorityCapability,
  AuthorityMap,
  AuthorityRoute,
  MapSigner,
  MapSignerKind,
  RouteMember,
  RoutePeople,
  RouteSpendLimit,
  SpendingPower,
} from "./types.js";

/** Everything the map needs to read a smart treasury, as the CLI has it after reading the chain. */
export interface SmartAuthorityInput {
  readonly account: string;
  readonly state: SmartState;
  /** Contracts that batch payouts, so a rule scoped to one is not taken for a token rule. */
  readonly batchContracts?: readonly string[];
  /** How a signer is written on screen. The default is the signer label with a passkey's longer check. */
  readonly label?: (s: SignerRef) => string;
}

const GOVERNANCE: CapabilitySeed = {
  id: "governance",
  title: "Change rules, signers and policies of the treasury",
  kind: "governance",
};
/**
 * What a spending limit on a token's rule leaves the rule able to do. The shared spending limit policy
 * (OpenZeppelin stellar-accounts 0.8.0) accepts only `transfer` with an amount inside the limit and
 * stops every other call with "not allowed", `approve` included.
 */
export const LIMIT_REACH_NOTE =
  "Its spending limit lets through only a transfer inside the limit: any other function of the token (approve, transfer_from, burn, mint and the rest) is refused by the limit, so this rule cannot grant an allowance or move value any other way.";

const DEPLOY: CapabilitySeed = { id: "deploy", title: "Deploy contracts", kind: "deploy" };
const ANY_CALL: CapabilitySeed = {
  id: "any-call",
  title: "Make any call at all (a Default rule covers every call)",
  kind: "any-call",
};

function signerKind(s: SignerRef): MapSignerKind {
  if (s.kind === "delegated") {
    return StrKey.isValidContract(s.address) ? "delegated-contract" : "delegated-account";
  }
  if (isEd25519Verifier(s.verifier)) return "key";
  return pinnedContract(s.verifier)?.name === "WebAuthn verifier" ? "passkey" : "verifier-key";
}

function authoritySigner(s: SignerRef, label: (s: SignerRef) => string): MapSigner {
  const kind = signerKind(s);
  const address = addressesBehind(s)[0];
  const concern = signerConcern(s);
  const note =
    concern?.why ??
    (kind === "delegated-account"
      ? "a delegated account: how that account itself approves or recovers is not inspected"
      : undefined);
  return {
    id: signerId(s),
    label: label(s),
    kind,
    ...(address === undefined ? {} : { address }),
    canApprove: true,
    ...(note === undefined ? {} : { note }),
  };
}

/** What a rule asks for, or why this product cannot say. */
type Reading =
  | {
      readonly ok: true;
      readonly need: number;
      readonly unit: "weight" | "approvals";
      readonly members: readonly RouteMember[];
    }
  | { readonly ok: false; readonly why: string };

/** Said on every rule with a weighted threshold: read here, not run here. */
export const WEIGHTED_NOTE =
  "This product cannot run a rule with a weighted approval threshold: it reads the weights to say who could act, but it does not offer payouts, proposals or approvals under this rule. The chain accepts them, so they would have to be made with other software.";

function readRequirement(rule: RuleView): Reading {
  const unknown = rule.policies.filter((p) => p.kind === "unknown");
  if (unknown.length > 0) {
    return {
      ok: false,
      why: `a policy this product does not know decides what it needs (${unknown.map((p) => p.address).join(", ")})`,
    };
  }
  const weighted = rule.policies.filter((p) => p.kind === "weighted-threshold");
  const plain = rule.policies.filter((p) => p.kind === "threshold");
  if (weighted.length > 1 || (weighted.length === 1 && plain.length > 0)) {
    return {
      ok: false,
      why: "it combines policies in a way this product does not read (a weighted policy with another threshold policy)",
    };
  }
  if (rule.policies.some((p) => p.kind === "spending-limit" && p.limit === undefined)) {
    return { ok: false, why: "its spending limit could not be read" };
  }
  if (weighted.length === 1) {
    const w = weightedRequirement(rule);
    if (!w) return { ok: false, why: "the weights of its weighted policy could not be read" };
    const weights = new Map(
      (weighted[0]?.weights ?? []).map((x) => [signerId(x.signer), x.weight] as const),
    );
    return {
      ok: true,
      need: w.threshold,
      unit: "weight",
      members: rule.signers.map((s) => ({
        id: signerId(s),
        weight: weights.get(signerId(s)) ?? 0,
      })),
    };
  }
  if (plain.some((p) => p.threshold === undefined)) {
    return { ok: false, why: "its approval threshold could not be read" };
  }
  const n = approvalsRequired(rule);
  if (n === null) return { ok: false, why: "what it needs could not be worked out" };
  return {
    ok: true,
    need: n,
    unit: "approvals",
    members: rule.signers.map((s) => ({ id: signerId(s), weight: 1 })),
  };
}

function limitOf(rule: RuleView, state: SmartState): RouteSpendLimit | undefined {
  const limits = rule.policies
    .filter((p) => p.kind === "spending-limit" && p.limit !== undefined)
    .sort((a, b) => Number((a.limit as bigint) - (b.limit as bigint)));
  const p = limits[0];
  if (!p || p.limit === undefined) return undefined;
  const token = rule.scope.kind === "call" ? rule.scope.contract : undefined;
  const units = state.units ?? {};
  const room = state.headroom?.[rule.id];
  const shown = {
    amount: p.limit.toString(),
    display: tokenAmount(token, p.limit, units),
    periodLedgers: p.periodLedgers ?? 0,
    period: approxTime((p.periodLedgers ?? 0) * 5),
  };
  // The policy is read once per rule, for the first limit on it. It is the figure for the limit shown
  // only when that is the same limit.
  if (room === undefined) {
    return { ...shown, spentWhy: "what this period has spent could not be read just now" };
  }
  if (room.limit !== p.limit) {
    return {
      ...shown,
      spentWhy: "what this period has spent is not shown, because the rule has more than one limit",
    };
  }
  const left = room.remaining < 0n ? 0n : room.remaining;
  // The limit already names the token, so the two figures after it are plain numbers when the
  // token's decimals are known, and stay with their unit when they are not.
  const unit = token === undefined ? undefined : units[token];
  const figure = (n: bigint): string =>
    unit?.decimals === undefined
      ? tokenAmount(token, n, units)
      : formatUnits(n, { decimals: unit.decimals });
  return {
    ...shown,
    spent: {
      amount: room.spent.toString(),
      display: figure(room.spent),
      leftDisplay: figure(left),
      ledger: room.ledger,
    },
  };
}

function scopeText(scope: Scope, account: string, kindOf: (c: string) => CapabilitySeed["kind"]) {
  switch (scope.kind) {
    case "default":
      return "any call";
    case "create":
      return `creating a contract from the code ${scope.wasmHash}`;
    case "create-ref":
      return `creating contracts for ${scope.owner} tagged ${scope.tag}`;
    case "call":
      if (scope.contract === account) return "calls to the treasury itself (its rules and signers)";
      switch (kindOf(scope.contract)) {
        case "move-token":
          return `calls to the token contract ${scope.contract}`;
        case "batch":
          return `calls to the batch contract ${scope.contract}`;
        default:
          return `calls to the contract ${scope.contract}, any function of it (the account's rules do not restrict function names)`;
      }
  }
}

/** The capability a rule of this scope grants by itself, besides what a Default rule adds. */
function seedFor(
  scope: Scope,
  account: string,
  kindOf: (c: string) => CapabilitySeed["kind"],
  state: SmartState,
): CapabilitySeed | undefined {
  switch (scope.kind) {
    case "default":
      return undefined;
    case "create":
    case "create-ref":
      return DEPLOY;
    case "call": {
      if (scope.contract === account) return GOVERNANCE;
      const c = scope.contract;
      switch (kindOf(c)) {
        case "move-token":
          return {
            id: `move:${c}`,
            title: `Move ${tokenText(c, state.units ?? {}).name} (${c})`,
            kind: "move-token",
          };
        case "batch":
          return {
            id: `batch:${c}`,
            title: `Pay out through the batch contract ${c}`,
            kind: "batch",
          };
        default:
          return { id: `call:${c}`, title: `Call any function of ${c}`, kind: "call-contract" };
      }
    }
  }
}

function peopleOf(
  rule: RuleView,
  reading: Reading & { readonly ok: true },
  label: (s: SignerRef) => string,
  holders: Holders,
): RoutePeople | undefined {
  const slots: SignerSlot[] = rule.signers.map((s) => ({
    label: label(s),
    addresses: addressesBehind(s),
  }));
  const check = peopleBehind(slots, reading.need);
  if (check.shared.length === 0) return undefined;
  if (reading.unit === "approvals") {
    return { shared: check.shared, fewestPeople: check.fewestPeople, alone: check.alone };
  }
  // The one-person check counts slots; a weighted rule counts weight, so its shared keys are asked
  // directly whether the slots one key holds reach the requirement.
  const alone = rule.signers.some((s) => {
    const mine = holders(signerId(s));
    return (
      mine.size > 1 &&
      reaches({ members: reading.members, need: reading.need }, (id) => mine.has(id))
    );
  });
  return { shared: check.shared, fewestPeople: null, alone };
}

/** What a standing order's rule is on the map: usable until its last payment, and needing nobody. */
function orderRoute(rule: RuleView, order: OrderState, state: SmartState): AuthorityRoute {
  const units = state.units ?? {};
  const amount = (n: bigint): string => tokenAmount(order.token, n, units);
  const text = stateText(order, amount);
  const dead =
    ruleUnusable(rule, state.ledger) ??
    (order.paymentsLeft === 0 ? "all its payments have been sent" : undefined);
  return {
    id: `rule:${rule.id}`,
    title: ruleLabel(rule),
    ruleId: rule.id,
    scope: `calls to the token contract ${order.token}, only the transfer this order declares`,
    status: dead === undefined ? "usable" : "unusable",
    ...(dead === undefined ? {} : { why: dead }),
    requirement: text,
    need: 0,
    unit: "approvals",
    members: [],
    validUntil: rule.validUntil,
    grants: [`order:${rule.id}`],
    notes: [
      "Nobody signs for this rule: it keeps paying whatever signers are lost, until governance removes the rule. It is not counted against any payout limit.",
    ],
    order: {
      token: order.token,
      payee: order.payee,
      amount: order.amount.toString(),
      display: amount(order.amount),
      periodSeconds: order.periodSeconds.toString(),
      payments: order.payments,
      paymentsLeft: order.paymentsLeft,
      nextDue: order.nextDue.toString(),
      text,
    },
    fewest: dead === undefined ? 0 : null,
    groups: [],
    groupCount: dead === undefined ? 1 : 0,
    groupsExact: true,
    aloneKeys: [],
  };
}

/** What anyone may get done under an order: one payment, with no key needed for it. */
function orderCapability(route: AuthorityRoute): AuthorityCapability {
  const o = route.order as NonNullable<AuthorityRoute["order"]>;
  const possible = route.status === "usable";
  return {
    id: `order:${route.ruleId}`,
    title: `Send the next payment of the standing order ${route.title} (${o.display} to ${o.payee}; anyone may send it, no signature is asked)`,
    kind: "standing-order",
    routes: [route.id],
    unlimited: false,
    complete: true,
    possible,
    fewest: possible ? 0 : null,
    groups: [],
    groupCount: possible ? 1 : 0,
    groupsExact: true,
    aloneKeys: [],
    lossStopsKeys: [],
  };
}

/** For each token a live order pays: the payout limit per period plus each order's amount per period. */
function spendingPower(
  state: SmartState,
  orders: ReadonlyMap<number, OrderState>,
): SpendingPower[] {
  const tokens = [
    ...new Set([...orders.values()].filter((o) => o.paymentsLeft > 0).map((o) => o.token)),
  ];
  return tokens.flatMap((token) => {
    const text = spendingPowerText(
      state.rules,
      token,
      (n) => tokenAmount(token, n, state.units ?? {}),
      5,
    );
    return text === undefined ? [] : [{ token, text }];
  });
}

/** The authority map of a smart treasury. */
export function smartAuthorityMap(input: SmartAuthorityInput): AuthorityMap {
  const { account, state } = input;
  const label = input.label ?? ((s: SignerRef): string => signerLabelChecked(s));
  const batches = new Set(input.batchContracts ?? []);
  const limited = new Set(
    state.rules.flatMap((r) => (r.scope.kind === "call" && hasLimit(r) ? [r.scope.contract] : [])),
  );
  const kindOf = (c: string): CapabilitySeed["kind"] =>
    batches.has(c)
      ? "batch"
      : limited.has(c) || state.units?.[c] !== undefined
        ? "move-token"
        : "call-contract";

  const signers = new Map<string, MapSigner>();
  for (const r of state.rules) {
    for (const s of r.signers) {
      if (!signers.has(signerId(s))) signers.set(signerId(s), authoritySigner(s, label));
    }
  }
  const holders = holdersOf([...signers.values()]);

  const seeds = new Map<string, CapabilitySeed>([[GOVERNANCE.id, GOVERNANCE]]);
  const orders = new Map(ordersOf(state.rules).map((o) => [o.rule.id, o.order] as const));
  for (const r of state.rules) {
    if (orders.has(r.id)) continue;
    const seed = seedFor(r.scope, account, kindOf, state);
    if (seed) seeds.set(seed.id, seed);
    if (r.scope.kind === "default") seeds.set(ANY_CALL.id, ANY_CALL);
  }
  const allIds = [...seeds.keys()];

  const orderRoutes = new Map<number, AuthorityRoute>();
  const routes = state.rules.map((rule) => {
    const held = orders.get(rule.id);
    if (held) {
      const route = orderRoute(rule, held, state);
      orderRoutes.set(rule.id, route);
      return route;
    }
    const reading = readRequirement(rule);
    const dead = ruleUnusable(
      rule,
      state.ledger,
      isGovernanceScope(rule.scope, account) ? account : undefined,
    );
    const own = seedFor(rule.scope, account, kindOf, state);
    const notes: string[] = [];
    if (rule.scope.kind === "default") {
      notes.push("A Default rule covers every call, so it also grants everything else listed.");
    }
    if (rule.policies.some((p) => p.kind === "weighted-threshold")) {
      notes.push(WEIGHTED_NOTE);
    }
    if (reading.ok && reading.unit === "weight") {
      const none = reading.members.filter((m) => m.weight === 0).length;
      if (none > 0) {
        notes.push(`${none} of its signers have no weight in the policy and count for nothing.`);
      }
    }
    if (rule.scope.kind === "call" && rule.scope.contract === account) {
      notes.push(
        "Whoever can approve under this rule can also have the treasury call any contract through its own execute call, so it can move any token without a spending limit. That is why governance should ask for more approvals than payouts.",
      );
    }
    if (rule.policies.filter((p) => p.kind === "spending-limit").length > 1) {
      notes.push("It has more than one spending limit; the smallest is shown.");
    }
    if (
      rule.scope.kind === "call" &&
      rule.scope.contract !== account &&
      kindOf(rule.scope.contract) === "move-token" &&
      hasLimit(rule)
    ) {
      notes.push(LIMIT_REACH_NOTE);
    }
    const people = reading.ok ? peopleOf(rule, reading, label, holders) : undefined;
    const status = dead ? "unusable" : reading.ok ? "usable" : "unknown";
    const why = dead ?? (reading.ok ? undefined : reading.why);
    const limit = limitOf(rule, state);
    const seed: RouteSeed = {
      id: `rule:${rule.id}`,
      title: ruleLabel(rule),
      ruleId: rule.id,
      scope: scopeText(rule.scope, account, kindOf),
      status,
      ...(why === undefined ? {} : { why }),
      requirement: requirementText(rule),
      need: reading.ok ? reading.need : null,
      unit: reading.ok ? reading.unit : "approvals",
      members: reading.ok ? reading.members : [],
      validUntil: rule.validUntil,
      ...(limit ? { limit } : {}),
      grants: rule.scope.kind === "default" ? allIds : own ? [own.id] : [],
      ...(people ? { people } : {}),
      notes,
    };
    return completeRoute(seed, holders);
  });

  const capabilities: AuthorityCapability[] = [
    ...[...seeds.values()].map((seed) =>
      capabilityOf(
        seed,
        routes.filter((r) => r.grants.includes(seed.id)),
        holders,
      ),
    ),
    ...[...orderRoutes.values()].map(orderCapability),
  ];
  const power = spendingPower(state, orders);
  const list = [...signers.values()];
  const unknown = routes.filter((r) => r.status === "unknown");
  return {
    kind: "smart",
    account,
    ledger: state.ledger,
    ...(power.length > 0 ? { spendingPower: power } : {}),
    signers: list,
    routes,
    capabilities,
    aloneKeys: keyFacts(list, capabilities, (c) => c.aloneKeys),
    lossStops: keyFacts(list, capabilities, (c) => c.lossStopsKeys),
    notes:
      unknown.length === 0
        ? []
        : [
            `${unknown.length === 1 ? "One rule is" : `${unknown.length} rules are`} not read (${unknown.map((r) => r.title).join(", ")}): what ${unknown.length === 1 ? "it" : "they"} could grant is marked incomplete and its signers are not counted in any group.`,
          ],
  };
}
