// One sentence for every governance decode: who can act alone, before and after the change. It is
// read off the authority map of the rules as they stand and of the rules as they would stand, so
// the arithmetic is the map's own (`aloneKeys`, the limit of a route) and nothing here counts
// approvals itself. It is decode text: it is not hashed, not part of a vector and not part of the
// pool's API.

import { smartAuthorityMap } from "../authority/smart.js";
import type { AuthorityCapability, AuthorityMap } from "../authority/types.js";
import type { SmartState } from "../proposals/revalidate.js";
import type { RuleView } from "./rules.js";
import type { SignerRef } from "./signers.js";

export interface ActAlone {
  /** The sentence, in the one form below. */
  readonly text: string;
  /** False when nobody gains or loses the power to act alone and governance asks for the same signers. */
  readonly changed: boolean;
}

const SAME = "No change in who can act alone.";
const NOBODY_NOW = "nobody alone";
const NOBODY_AFTER = "nobody can act alone";

const lower = (s: string): string => s.charAt(0).toLowerCase() + s.slice(1);

/** What one key can get done alone under one capability, in words, with its spending limit when it has one. */
function phrase(map: AuthorityMap, cap: AuthorityCapability, key: string): string {
  if (cap.kind === "governance") {
    return "change rules, signers and policies of the treasury, which also lets it move any token with no limit";
  }
  if (cap.kind === "move-token") {
    const routes = map.routes.filter(
      (r) => r.status === "usable" && r.grants.includes(cap.id) && r.aloneKeys.includes(key),
    );
    const free = routes.some((r) => r.limit === undefined);
    const first = routes.flatMap((r) => (r.limit === undefined ? [] : [r.limit]))[0];
    const how =
      free || first === undefined ? "with no limit" : `up to ${first.display} per ${first.period}`;
    return `${lower(cap.title)} ${how}`;
  }
  return lower(cap.title);
}

/** The entries of one map: every key that can do something alone, with what. Orders need nobody and are left out. */
function entriesOf(map: AuthorityMap): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const cap of map.capabilities) {
    if (cap.kind === "standing-order") continue;
    for (const key of cap.aloneKeys) {
      const label = map.signers.find((s) => s.id === key)?.label ?? key;
      const list = out.get(label) ?? [];
      list.push(phrase(map, cap, key));
      out.set(label, list);
    }
  }
  return out;
}

const textOf = (entries: ReadonlyMap<string, readonly string[]>, nobody: string): string =>
  entries.size === 0
    ? nobody
    : [...entries].map(([who, what]) => `${who} alone can ${what.join(" and ")}`).join("; ");

const governanceFewest = (map: AuthorityMap): number | null =>
  map.capabilities.find((c) => c.kind === "governance")?.fewest ?? null;

const unreadRules = (map: AuthorityMap): boolean => map.routes.some((r) => r.status === "unknown");

/**
 * Who can act alone after the rules change, compared with now. Both sides are the authority map
 * of the given state: `before` as it is, `after` with the projected rules. `label` names a signer
 * as everywhere else does.
 */
export function describeActAlone(input: {
  readonly account: string;
  readonly before: SmartState;
  readonly after: readonly RuleView[];
  readonly label?: (s: SignerRef) => string;
}): ActAlone {
  const mapOf = (rules: readonly RuleView[]): AuthorityMap =>
    smartAuthorityMap({
      account: input.account,
      state: { ...input.before, rules },
      ...(input.label === undefined ? {} : { label: input.label }),
    });
  const was = mapOf(input.before.rules);
  const will = mapOf(input.after);
  const wasEntries = entriesOf(was);
  const willEntries = entriesOf(will);
  const wasText = textOf(wasEntries, NOBODY_NOW);
  const aloneSame = wasText === textOf(willEntries, NOBODY_NOW);
  const gWas = governanceFewest(was);
  const gWill = governanceFewest(will);
  const govChanged = gWas !== null && gWill !== null && gWas !== gWill;
  const govText = govChanged
    ? `Changing the treasury's own rules will need ${gWill} signer${gWill === 1 ? "" : "s"} (now ${gWas}).`
    : "";
  const caution =
    unreadRules(was) || unreadRules(will)
      ? " A rule this product cannot read is among the rules, so this counts only the rules it can read."
      : "";
  if (aloneSame && !govChanged) return { text: `${SAME}${caution}`, changed: false };
  if (aloneSame) return { text: `${SAME} ${govText}${caution}`, changed: true };
  const head = `After this change: ${textOf(willEntries, NOBODY_AFTER)} (now: ${wasText}).`;
  return { text: `${head}${govText === "" ? "" : ` ${govText}`}${caution}`, changed: true };
}
