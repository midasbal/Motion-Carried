// The signer-loss drill: given keys that are gone, what the remaining signers can still do, whether
// the treasury can still be repaired, and the change the govern planner would build to replace or
// remove the lost keys. Everything is arithmetic on the map; the draft is a dry run and is never posted.

import { StrKey } from "@stellar/stellar-sdk";
import { signerName } from "../accounts/approver.js";
import { approvalsRequired, type RuleView, ruleLabel } from "../accounts/rules.js";
import { ed25519Signer, type SignerRef, signerId } from "../accounts/signers.js";
import { reachable, signingWeight } from "../classic/authority.js";
import type { ClassicAccountInfo } from "../classic/threshold.js";
import {
  type ClassicGovernChange,
  ClassicGovernRefused,
  planClassicGovern,
} from "../govern/classic.js";
import { type GovernOp, GovernRefused, planSmartGovernance } from "../govern/smart.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import { holdersOf, requirementOf } from "./facts.js";
import { reaches } from "./groups.js";
import { type AuthorityInput, buildAuthorityMap } from "./map.js";
import type { SmartAuthorityInput } from "./smart.js";
import type {
  AuthorityCapability,
  AuthorityMap,
  AuthorityRoute,
  DraftOp,
  Drill,
  DrillCapability,
  DrillLostKey,
  DrillOptions,
  DrillRecovery,
  EachKeyDrill,
  KeyDrillRow,
  RecoveryDraft,
} from "./types.js";

/** The capability that changes the signers: the high threshold, or governance. */
const governanceOf = (map: AuthorityMap): string =>
  map.kind === "classic" ? "signers" : "governance";

const WHAT_IS_CHANGED: Record<AuthorityMap["kind"], string> = {
  classic: "change the signers or the thresholds",
  smart: "change a rule, a signer or a policy",
};

// ---------------------------------------------------------------- what the lost keys are

function resolveLost(
  map: AuthorityMap,
  names: readonly string[],
): { ids: Set<string>; lost: DrillLostKey[]; notFound: string[] } {
  const holders = holdersOf(map.signers);
  const byId = new Map(map.signers.map((s) => [s.id, s]));
  const named = new Map<string, string | undefined>();
  const notFound: string[] = [];
  for (const name of names) {
    const direct = byId.get(name);
    const matches = direct ? [direct] : map.signers.filter((s) => s.address === name);
    if (matches.length === 0) notFound.push(name);
    for (const m of matches) named.set(m.id, undefined);
  }
  const ids = new Set(named.keys());
  for (const id of named.keys()) {
    for (const same of holders(id)) {
      if (!ids.has(same)) named.set(same, id);
      ids.add(same);
    }
  }
  const lost = [...named].map(([id, sameKeyAs]) => ({
    id,
    label: byId.get(id)?.label ?? id,
    ...(sameKeyAs === undefined ? {} : { sameKeyAs }),
  }));
  return { ids, lost, notFound };
}

// ---------------------------------------------------------------- what remains

/** What the signers who are not lost add up to in one route. */
const remainingIn = (r: AuthorityRoute, lost: ReadonlySet<string>): number =>
  r.members.filter((m) => !lost.has(m.id)).reduce((n, m) => n + m.weight, 0);

/** What a route asks for and what the signers left give it, in a clause. */
const shortfall = (r: AuthorityRoute, lost: ReadonlySet<string>): string => {
  const have = remainingIn(r, lost);
  return r.unit === "weight"
    ? `${r.title} needs weight ${r.need}, the remaining signers add up to ${have}`
    : `${r.title} needs ${r.need} approvals, ${have === 1 ? "one signer is" : `${have} signers are`} left`;
};

function standing(map: AuthorityMap, lost: ReadonlySet<string>): DrillCapability[] {
  const byId = new Map(map.routes.map((r) => [r.id, r]));
  return map.capabilities.map((cap: AuthorityCapability) => {
    const routes = cap.routes.map((id) => byId.get(id) as AuthorityRoute);
    const usable = routes.filter((r) => r.status === "usable" && r.need !== null);
    const closest = [...usable].sort(
      (a, b) =>
        (a.need as number) - remainingIn(a, lost) - ((b.need as number) - remainingIn(b, lost)),
    )[0];
    const [status, why] =
      cap.kind === "standing-order" && usable.length > 0
        ? (["remains", "it needs no signature, so no lost key stops it"] as const)
        : usable.some((r) => reaches(requirementOf(r), (id) => !lost.has(id)))
          ? (["remains", "enough of its signers are left"] as const)
          : routes.some((r) => r.status === "unknown")
            ? (["unknown", "only a rule this product cannot read could still grant it"] as const)
            : closest
              ? (["gone", shortfall(closest, lost)] as const)
              : routes.length === 0
                ? (["gone", "no rule covers it"] as const)
                : (["gone", "every rule that covers it has ended or can never be met"] as const);
    return { id: cap.id, title: cap.title, wasPossible: cap.possible, status, why };
  });
}

function recoveryOf(map: AuthorityMap, caps: readonly DrillCapability[]): DrillRecovery {
  const gov = caps.find((c) => c.id === governanceOf(map)) as DrillCapability;
  const what = WHAT_IS_CHANGED[map.kind];
  if (gov.status === "remains") {
    return {
      possible: true,
      reason: `The remaining signers can still ${what}.`,
    };
  }
  if (!gov.wasPossible) {
    return {
      possible: false,
      reason: `Nobody could ${what} even before a key was lost (${gov.why}).`,
    };
  }
  if (gov.status === "unknown") {
    return {
      possible: false,
      reason: `Whether the remaining signers can ${what} cannot be told: ${gov.why}.`,
    };
  }
  return {
    possible: false,
    reason: `No group of the remaining signers can ${what}. The treasury cannot be changed again.`,
  };
}

// ---------------------------------------------------------------- the draft

const GOVERNANCE_NOTE =
  "Nothing is signed, proposed or sent: this is a dry run of the govern planner.";
const NO_REPLACEMENT = "No replacement key is added, so fewer signers are left than before.";

function classicDraft(
  account: ClassicAccountInfo,
  lost: ReadonlySet<string>,
  options: DrillOptions,
): RecoveryDraft {
  const replace = (options.replaceWith ?? []).map((r) => ({ key: r.key, weight: r.weight ?? 1 }));
  const removeSigners = account.signers
    .filter((s) => lost.has(s.key) && s.key !== account.id)
    .map((s) => s.key);
  const masterLost = account.signers.some(
    (s) => s.key === account.id && lost.has(s.key) && s.weight > 0,
  );
  const notes = [GOVERNANCE_NOTE];
  if (replace.length === 0) notes.push(NO_REPLACEMENT);
  const after = [
    ...account.signers.filter((s) => !lost.has(s.key)),
    ...replace.map((r) => ({ key: r.key, weight: r.weight, type: "ed25519_public_key" })),
  ];
  const total = signingWeight(after);
  const lowered: { low?: number; medium?: number; high?: number } = {};
  for (const c of ["low", "medium", "high"] as const) {
    if (!reachable(total, account.thresholds[c])) lowered[c] = total;
  }
  const lowering = options.allowLowering === true && Object.keys(lowered).length > 0;
  if (lowering) {
    notes.push(
      `Lowers ${Object.entries(lowered)
        .map(([c, v]) => `the ${c} threshold from ${account.thresholds[c as "low"]} to ${v}`)
        .join(", ")}: the remaining signers add up to weight ${total}.`,
    );
  } else if (Object.keys(lowered).length > 0) {
    notes.push(
      "A threshold is above what the remaining signers add up to; nothing is lowered unless lowering is allowed.",
    );
  }
  const change: ClassicGovernChange = {
    ...(removeSigners.length > 0 ? { removeSigners } : {}),
    ...(replace.length > 0 ? { addSigners: replace } : {}),
    ...(masterLost ? { masterWeight: 0 } : {}),
    ...(lowering ? { thresholds: lowered } : {}),
  };
  const classic = {
    removeSigners,
    addSigners: replace,
    ...(masterLost ? { masterWeight: 0 } : {}),
    ...(lowering ? { thresholds: lowered } : {}),
  };
  if (Object.keys(change).length === 0) {
    return { status: "empty", steps: [], findings: [], critical: false, refused: [], notes };
  }
  try {
    const plan = planClassicGovern(account, change);
    return {
      status: "ready",
      steps: plan.steps,
      findings: plan.findings,
      critical: plan.critical,
      refused: [],
      notes,
      classic,
    };
  } catch (e) {
    if (!(e instanceof ClassicGovernRefused)) throw e;
    return {
      status: "refused",
      steps: [],
      findings: [],
      critical: false,
      refused: e.reasons,
      notes,
      classic,
    };
  }
}

/** The governance rule the remaining signers can approve with: the product's own named one first, then the strictest. */
function chooseVia(
  map: AuthorityMap,
  rules: readonly RuleView[],
  lost: ReadonlySet<string>,
): number | undefined {
  const byId = new Map(map.routes.map((r) => [r.id, r]));
  const gov = map.capabilities.find((c) => c.id === "governance");
  const candidates = (gov?.routes ?? [])
    .map((id) => byId.get(id) as AuthorityRoute)
    .filter(
      (r) =>
        r.status === "usable" &&
        r.need !== null &&
        reaches(requirementOf(r), (id) => !lost.has(id)),
    );
  const named = candidates.find((r) => {
    const rule = rules.find((x) => x.id === r.ruleId);
    return rule?.name === "governance" && rule.scope.kind === "call";
  });
  const strictest = [...candidates].sort(
    (a, b) =>
      (b.need as number) - (a.need as number) || (a.ruleId as number) - (b.ruleId as number),
  )[0];
  return (named ?? strictest)?.ruleId;
}

function smartDraft(
  input: SmartAuthorityInput,
  map: AuthorityMap,
  lost: ReadonlySet<string>,
  options: DrillOptions,
): RecoveryDraft {
  const notes = [GOVERNANCE_NOTE];
  const invalid = (options.replaceWith ?? []).filter((r) => !StrKey.isValidEd25519PublicKey(r.key));
  if (invalid.length > 0) {
    return {
      status: "refused",
      steps: [],
      findings: [],
      critical: false,
      refused: invalid.map((r) => `"${r.key}" is not a G address.`),
      notes,
    };
  }
  const adds: SignerRef[] = (options.replaceWith ?? []).map((r) =>
    ed25519Signer(TESTNET_CONTRACTS.ed25519Verifier, StrKey.decodeEd25519PublicKey(r.key)),
  );
  const ops: GovernOp[] = [];
  const named: DraftOp[] = [];
  const routes = new Map(map.routes.map((r) => [r.ruleId, r]));
  for (const rule of input.state.rules) {
    const gone = rule.signers.filter((s) => lost.has(signerId(s)));
    if (gone.length === 0) continue;
    const name = ruleLabel(rule);
    const route = routes.get(rule.id) as AuthorityRoute;
    if (route.status === "unusable") {
      notes.push(`${name}: left alone, it cannot authorize anything (${route.why}).`);
      continue;
    }
    if (route.status === "unknown" || route.unit === "weight") {
      notes.push(`${name}: not drafted: this product does not change weights or unknown policies.`);
      continue;
    }
    const kept = rule.signers.length - gone.length + adds.length;
    const policies = rule.policies.filter((p) => p.kind === "threshold");
    const needs = approvalsRequired(rule) ?? 0;
    let lower: number | undefined;
    if (policies.length > 0 && needs > kept) {
      if (kept < 1) {
        notes.push(`${name}: every signer of it is lost; remove the rule with govern remove-rule.`);
        continue;
      }
      if (policies.length > 1 || options.allowLowering !== true) {
        notes.push(
          `${name}: stuck: it needs ${needs} approvals and would be left with ${kept} signer${kept === 1 ? "" : "s"}. ${policies.length > 1 ? "It has more than one threshold policy, which this product does not change." : "Nothing is lowered unless lowering is allowed."}`,
        );
        continue;
      }
      lower = kept;
      notes.push(`${name}: lowers the approvals it needs from ${needs} to ${kept}.`);
    }
    for (const s of adds) {
      ops.push({ kind: "add-signer", ruleId: rule.id, signers: [s] });
      named.push({ kind: "add-signer", ruleId: rule.id, signer: signerId(s) });
    }
    for (const s of gone) {
      ops.push({ kind: "remove-signer", ruleId: rule.id, signer: s });
      named.push({ kind: "remove-signer", ruleId: rule.id, signer: signerId(s) });
    }
    if (lower !== undefined) {
      ops.push({ kind: "set-threshold", ruleId: rule.id, threshold: lower });
      named.push({ kind: "set-threshold", ruleId: rule.id, threshold: lower });
    }
  }
  if (adds.length === 0 && ops.length > 0) notes.push(NO_REPLACEMENT);
  const via = chooseVia(map, input.state.rules, lost);
  if (ops.length === 0 || via === undefined) {
    return { status: "empty", steps: [], findings: [], critical: false, refused: [], notes };
  }
  const smart = { via, ops: named };
  const label = input.label ?? signerName;
  try {
    const plan = planSmartGovernance(
      {
        account: input.account,
        state: input.state,
        ops,
        via,
        ...(input.batchContracts ? { batchContracts: input.batchContracts } : {}),
      },
      label,
    );
    return {
      status: "ready",
      steps: plan.steps.map((s) => s.summary),
      findings: plan.findings,
      critical: plan.critical,
      refused: [],
      notes,
      smart,
    };
  } catch (e) {
    if (!(e instanceof GovernRefused)) throw e;
    return {
      status: "refused",
      steps: [],
      findings: [],
      critical: false,
      refused: e.reasons,
      notes,
      smart,
    };
  }
}

// ---------------------------------------------------------------- the words

function summaryOf(
  lost: readonly DrillLostKey[],
  notFound: readonly string[],
  caps: readonly DrillCapability[],
  recovery: DrillRecovery,
  frozen: boolean,
): string[] {
  const out: string[] = [];
  if (notFound.length > 0) out.push(`Not a signer of this treasury: ${notFound.join(", ")}.`);
  if (lost.length === 0) {
    out.push("No key is lost, so nothing changes.");
    return out;
  }
  out.push(`Lost: ${lost.map((l) => l.label).join("; ")}.`);
  const was = caps.filter((c) => c.wasPossible);
  const remains = was.filter((c) => c.status === "remains");
  const gone = was.filter((c) => c.status === "gone");
  if (remains.length > 0) out.push(`Still possible: ${remains.map((c) => c.title).join("; ")}.`);
  for (const c of gone) out.push(`Gone: ${c.title} (${c.why}).`);
  for (const c of was.filter((x) => x.status === "unknown"))
    out.push(`Cannot be told: ${c.title} (${c.why}).`);
  const orders = was.filter((c) => c.id.startsWith("order:"));
  if (orders.length > 0) {
    out.push(
      `${orders.length === 1 ? "A standing order keeps" : `${orders.length} standing orders keep`} paying whatever signers are lost, because no signature is asked for a payment, until governance cancels ${orders.length === 1 ? "it" : "them"} (carried order cancel), which needs enough signers to be left.`,
    );
  }
  out.push(recovery.reason);
  if (remains.length === 0 && was.length > 0 && gone.length === was.length) {
    out.push("Nothing can be done with this treasury any more.");
  } else if (frozen) {
    out.push(
      "What still works goes on, but no signer can be replaced and nothing in the rules can be changed.",
    );
  }
  return out;
}

// ---------------------------------------------------------------- the drills

function drillOf(
  input: AuthorityInput,
  map: AuthorityMap,
  names: readonly string[],
  options: DrillOptions,
  drafting: boolean,
): Drill {
  const { ids, lost, notFound } = resolveLost(map, names);
  const capabilities = standing(map, ids);
  const recovery = recoveryOf(map, capabilities);
  const ids_ = (status: DrillCapability["status"]): string[] =>
    capabilities.filter((c) => c.status === status).map((c) => c.id);
  const gov = capabilities.find((c) => c.id === governanceOf(map)) as DrillCapability;
  const draft =
    drafting && recovery.possible && lost.length > 0
      ? input.kind === "classic"
        ? classicDraft(input.account, ids, options)
        : smartDraft(input, map, ids, options)
      : undefined;
  return {
    lost,
    notFound,
    capabilities,
    remains: ids_("remains"),
    gone: ids_("gone"),
    unknown: ids_("unknown"),
    recovery,
    summary: summaryOf(
      lost,
      notFound,
      capabilities,
      recovery,
      gov.wasPossible && gov.status === "gone",
    ),
    ...(draft ? { draft } : {}),
  };
}

/**
 * What is left when these keys are lost. `lost` names signers: a G address (a classic key, or every
 * slot of a smart treasury that the address stands for) or a smart signer id. A signer that is the
 * same key as a lost one is lost with it.
 */
export function drillLoss(
  input: AuthorityInput,
  lost: readonly string[],
  options: DrillOptions = {},
): Drill {
  return drillOf(input, buildAuthorityMap(input), lost, options, true);
}

/** Lose each key in turn: what stops, and whether the treasury could still be repaired. */
export function drillEachKey(input: AuthorityInput): EachKeyDrill {
  const map = buildAuthorityMap(input);
  const holders = holdersOf(map.signers);
  const done = new Set<string>();
  const rows: KeyDrillRow[] = [];
  for (const s of map.signers) {
    if (done.has(s.id)) continue;
    const same = [...holders(s.id)];
    for (const id of same) done.add(id);
    const drill = drillOf(input, map, [s.id], {}, false);
    rows.push({
      id: s.id,
      label: s.label,
      sameKey: same.filter((id) => id !== s.id),
      stops: drill.capabilities
        .filter((c) => c.wasPossible && c.status === "gone")
        .map((c) => c.id),
      unknown: drill.unknown,
      recoveryPossible: drill.recovery.possible,
    });
  }
  const gov = governanceOf(map);
  return {
    rows,
    stoppers: rows.filter((r) => r.stops.length > 0).map((r) => r.id),
    freezers: rows.filter((r) => r.stops.includes(gov)).map((r) => r.id),
  };
}
