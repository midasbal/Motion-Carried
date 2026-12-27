// Plain text for the authority map and the signer-loss drill, written for an 80 column terminal.
// A signer is named "key N" in every line and written out once in the list at the top, because a
// whole address does not fit in a sentence about groups of signers.
import { approxTime } from "../format.js";
import { plain } from "../text.js";
import { AUTHORITY_LIMITS } from "./map.js";
import type {
  AuthorityCapability,
  AuthorityMap,
  AuthorityRoute,
  Drill,
  EachKeyDrill,
  RecoveryDraft,
  RouteSpendLimit,
} from "./types.js";

const MARK: Record<"critical" | "warning" | "info", string> = {
  critical: "CRITICAL",
  warning: "WARNING ",
  info: "NOTE    ",
};

/** The short name of each signer of a map, by signer id. */
function handlesOf(map: AuthorityMap): (id: string) => string {
  const byId = new Map(map.signers.map((s, i) => [s.id, `key ${i + 1}`]));
  return (id) => byId.get(id) ?? id;
}

/** "key 2" before "key 10". */
const byNumber = (a: string, b: string): number => a.localeCompare(b, "en", { numeric: true });

const list = (items: readonly string[], none = "nobody", separator = ", "): string =>
  items.length === 0 ? none : items.join(separator);

const endText = (route: AuthorityRoute, ledger: number | undefined): string => {
  if (route.validUntil === null) return "never ends";
  if (ledger === undefined) return `ledger ${route.validUntil}`;
  const left = route.validUntil - ledger;
  return left < 0
    ? `EXPIRED: it ended at ledger ${route.validUntil}`
    : `ledger ${route.validUntil} (${approxTime(left * 5)} from now)`;
};

function signerLines(map: AuthorityMap, handle: (id: string) => string): string[] {
  return [
    `Signers (${map.signers.length}):`,
    ...map.signers.flatMap((s) => [
      `  ${handle(s.id)}  ${s.label}${s.canApprove ? "" : "  (cannot approve)"}`,
      // A passkey is named by its label ("passkey" and its check); the raw id stays in --json. A key behind a verifier this program does not know has no such name, so its id is shown.
      ...(s.kind === "verifier-key" ? [`         id ${s.id}`] : []),
      ...(s.note ? [`         ${s.note}`] : []),
    ]),
  ];
}

/** A limit as set, with what the period has spent so far, or why that is not known. */
export function limitLine(limit: RouteSpendLimit): string {
  const set = `${limit.display} per ${limit.period}`;
  if (limit.spent) {
    return `${set}: ${limit.spent.display} spent this period, ${limit.spent.leftDisplay} left`;
  }
  return `${set} (${limit.spentWhy ?? "what this period has spent is not shown"})`;
}

function ruleLines(
  map: AuthorityMap,
  handle: (id: string) => string,
  route: AuthorityRoute,
): string[] {
  const members = route.members.map(
    (m) => `${handle(m.id)}${route.unit === "weight" ? ` (weight ${m.weight})` : ""}`,
  );
  return [
    `  ${route.title}`,
    `    covers:       ${route.scope ?? ""}`,
    `    valid until:  ${endText(route, map.ledger)}`,
    `    needs:        ${route.status === "unknown" ? "unknown" : route.order ? `no signature: ${route.requirement}` : route.requirement}`,
    `    signers:      ${list(members, "none")}`,
    ...(route.limit ? [`    limit:        ${limitLine(route.limit)}`] : []),
    ...(route.status === "unknown" ? [`    UNKNOWN:      ${route.why ?? ""}`] : []),
    ...(route.status === "unusable" ? [`    UNUSABLE:     ${route.why ?? ""}`] : []),
    ...route.notes.map((n) => `    note:         ${n}`),
    ...(route.people?.shared ?? []).map(
      (p) =>
        `    one person:   ${p.labels.join(" and ")} are the same key (${p.address}), so one person can hold both`,
    ),
  ];
}

function thresholdLines(map: AuthorityMap): string[] {
  return (map.thresholds ?? []).flatMap((t) => [
    `  ${t.category.padEnd(6)} threshold ${t.threshold}: a total weight of ${t.required} is needed for`,
    ...t.operations.map((o) => `           - ${o}`),
  ]);
}

function powerLines(map: AuthorityMap): string[] {
  const rows = map.spendingPower ?? [];
  if (rows.length === 0) return [];
  return [
    "Spending power without a signature for each payment:",
    ...rows.map((r) => `  ${r.token}: the treasury can pay out ${r.text}`),
    "",
  ];
}

function limitText(cap: AuthorityCapability, routes: Map<string, AuthorityRoute>): string[] {
  if (cap.kind !== "move-token" && cap.kind !== "batch") return [];
  const usable = cap.routes
    .map((id) => routes.get(id))
    .filter((r): r is AuthorityRoute => r?.status === "usable");
  const limited = usable.filter((r) => r.limit);
  return [
    ...limited.map((r) => `  Limit: up to ${r.limit ? limitLine(r.limit) : ""} (${r.title})`),
    ...usable
      .filter((r) => !r.limit)
      .map((r) => `  Limit: none. ${r.title} has no spending limit.`),
  ];
}

function capabilityLines(
  cap: AuthorityCapability,
  routes: Map<string, AuthorityRoute>,
  handle: (id: string) => string,
): string[] {
  const out = [cap.title];
  if (!cap.possible) {
    out.push(
      cap.complete
        ? "  Possible: no. No rule that covers it can authorize anything now."
        : "  Possible: cannot be told. Only a rule this product cannot read could grant it.",
    );
    return out;
  }
  if (cap.kind === "standing-order") {
    out.push(
      "  Possible: yes, now or when it falls due. No signer is needed: anyone may send it, and no lost key stops it. Only governance removing the rule does.",
    );
    return out;
  }
  out.push(
    `  Possible: yes. Fewest signers needed: ${cap.fewest}.`,
    `  Smallest groups${cap.groupsExact ? "" : " (at least)"}: ${list(
      cap.groups.map((g) => g.map(handle).sort(byNumber).join(" + ")).sort(byNumber),
      "none",
      "; ",
    )}${cap.groupCount > cap.groups.length ? `; ${cap.groupCount} groups of that size, the first ${cap.groups.length} shown` : ""}`,
    `  Can act alone: ${list(cap.aloneKeys.map(handle))}`,
    `  Cannot be done without: ${list(cap.lossStopsKeys.map(handle), "nobody (no single key's loss stops it)")}`,
    ...limitText(cap, routes),
  );
  if (!cap.complete) {
    out.push(
      "  INCOMPLETE: a rule this product cannot read could also grant this. The groups are at least what the readable rules give, and no key's loss is certain to stop it.",
    );
  }
  return out;
}

/**
 * The authority map in words: signers, rules or thresholds, what the team can do, the honest limits.
 * `subject: "account"` is for an account the reader does not run (the inspect page): it is named an
 * account and its signers, never a treasury or "your team".
 */
export function renderAuthorityMap(
  map: AuthorityMap,
  network: string,
  opts: { readonly subject?: "treasury" | "account" } = {},
): string {
  const account = opts.subject === "account";
  const handle = handlesOf(map);
  const routes = new Map(map.routes.map((r) => [r.id, r]));
  const lines = [
    `Authority map of the ${map.kind === "smart" ? "smart" : "classic"} ${account ? "account" : "treasury"} ${map.account}`,
    `Network ${network}${map.ledger === undefined ? "" : `, rules read at ledger ${map.ledger}`}.`,
    "",
    ...signerLines(map, handle),
    "",
    ...(map.kind === "smart"
      ? ["Rules:", ...map.routes.flatMap((r) => ["", ...ruleLines(map, handle, r)])]
      : ["Thresholds:", ...thresholdLines(map)]),
    "",
    ...powerLines(map),
    account ? "What this account's signers can do:" : "What your team can do:",
    ...map.capabilities.flatMap((c) => ["", ...capabilityLines(c, routes, handle)]),
    "",
    "Single keys:",
    `  Can do something alone: ${list(
      map.aloneKeys.map((k) => `${handle(k.id)} (${k.capabilities.length})`),
      "no key",
    )}`,
    ...map.aloneKeys.map((k) => `    ${handle(k.id)}: ${k.capabilities.join("; ")}`),
    `  Loss alone stops something: ${list(
      map.lossStops.map((k) => `${handle(k.id)} (${k.capabilities.length})`),
      "no key",
    )}`,
    ...map.lossStops.map((k) => `    ${handle(k.id)}: ${k.capabilities.join("; ")}`),
    ...(map.notes.length > 0 ? ["", ...map.notes.map((n) => `Note: ${n}`)] : []),
    "",
    "What this map cannot tell you:",
    ...AUTHORITY_LIMITS.map((l) => `  - ${l}`),
  ];
  const text = plain(lines.join("\n"), { keep: "\n" });
  // The shared capability sentences speak of "the treasury": for an account somebody else runs it is "the account".
  return account ? text.replace(/\btreasury\b/g, "account") : text;
}

function draftLines(draft: RecoveryDraft): string[] {
  if (draft.status === "refused") {
    return [
      "The govern planner refuses the drafted change:",
      ...draft.refused.map((r) => `  - ${r}`),
      ...draft.notes.map((n) => `  ${n}`),
    ];
  }
  if (draft.status === "empty") {
    return ["No change could be drafted.", ...draft.notes.map((n) => `  ${n}`)];
  }
  return [
    "The change the govern planner would build (a dry run):",
    ...draft.steps.map((s, i) => `  ${i + 1}. ${s}`),
    ...(draft.findings.length > 0
      ? ["", "Findings:", ...draft.findings.map((f) => `  ${MARK[f.severity]}  ${f.message}`)]
      : []),
    ...(draft.notes.length > 0 ? ["", ...draft.notes.map((n) => `  ${n}`)] : []),
  ];
}

/**
 * The drill in words. `how` is the way to carry the drafted change out for real, built by the
 * caller, which knows how its own commands take arguments: the commands, or why there are none.
 */
export function renderDrill(
  drill: Drill,
  how: { readonly commands: readonly string[]; readonly note?: string } = { commands: [] },
): string {
  const lines = [
    ...drill.summary,
    "",
    "Capabilities after the loss:",
    ...drill.capabilities
      .filter((c) => c.wasPossible)
      .map((c) => `  ${c.status.toUpperCase().padEnd(7)} ${c.title}: ${c.why}`),
  ];
  if (drill.draft) {
    lines.push("", ...draftLines(drill.draft));
    if (how.commands.length > 0) {
      lines.push(
        "",
        how.commands.length === 1
          ? "To carry it out for real, as the remaining signers (replace NAME with one of their keys):"
          : "To carry it out for real, as the remaining signers, one proposal after the other (replace NAME with one of their keys):",
        ...how.commands.map((c) => `  ${c}`),
      );
      if (drill.draft.critical) {
        lines.push(
          "  The change is CRITICAL, so the command asks for its id to be typed on a terminal: --yes and --expect are refused.",
        );
      }
    }
    if (how.note) lines.push("", how.note);
  }
  lines.push(
    "",
    "This drill posted nothing and signed nothing.",
    "",
    "What this drill cannot tell you:",
    ...AUTHORITY_LIMITS.map((l) => `  - ${l}`),
  );
  return plain(lines.join("\n"), { keep: "\n" });
}

/** One line per key: what its loss alone stops, and whether the treasury could still be repaired. */
export function renderEachKey(map: AuthorityMap, each: EachKeyDrill): string {
  const handle = handlesOf(map);
  const titles = new Map(map.capabilities.map((c) => [c.id, c.title]));
  // A signer that cannot approve anything (an account's own key at weight 0) has nothing to lose.
  const canApprove = new Set(map.signers.filter((s) => s.canApprove).map((s) => s.id));
  const lines = [
    `Losing each key in turn, treasury ${map.account}:`,
    "",
    ...signerLines(map, handle),
    "",
    ...each.rows
      .filter((r) => canApprove.has(r.id))
      .map(
        (r) =>
          `  ${handle(r.id)}${r.sameKey.length > 0 ? ` (with ${r.sameKey.map(handle).join(", ")}, the same key)` : ""}: ${
            r.stops.length === 0
              ? "nothing stops"
              : `stops ${r.stops.map((id) => titles.get(id) ?? id).join("; ")}`
          }${r.unknown.length > 0 ? `; cannot be told for ${r.unknown.map((id) => titles.get(id) ?? id).join("; ")}` : ""}; ${r.recoveryPossible ? "the rest can repair it" : "it cannot be repaired"}`,
      ),
    "",
    `Keys whose loss alone stops something: ${list(each.stoppers.map(handle), "none")}`,
    `Keys whose loss alone freezes the rules and signers for good: ${list(each.freezers.map(handle), "none")}`,
    "",
    "What this drill cannot tell you:",
    ...AUTHORITY_LIMITS.map((l) => `  - ${l}`),
  ];
  return plain(lines.join("\n"), { keep: "\n" });
}
