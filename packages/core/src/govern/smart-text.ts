// The plan of a smart-treasury change in plain words: what runs, the rules before and after, the
// state after every call, the findings, and what it does to each open proposal. Text only; the
// command prints it (through the screen's plain-text filter) before the decode of the proposal.
import { describeActAlone } from "../accounts/act-alone.js";
import { formatUnits, type UnitFormat } from "../accounts/headroom.js";
import { isGovernanceScope, type RuleView, requirementText, ruleLabel } from "../accounts/rules.js";
import { signerLabel } from "../accounts/signer-label.js";
import { type SignerRef, signerId } from "../accounts/signers.js";
import { approxTime } from "../format.js";
import { ordersOf, stateText } from "../orders/describe.js";
import type { SmartGovernPlan } from "./smart.js";
import type { GovernFinding, ImpactItem } from "./types.js";

export interface PlanTextOptions {
  /** A signer in words (a keystore name with its key, or the whole key or address). */
  readonly label?: (s: SignerRef) => string;
  /** Token units by contract, to write a limit in whole units. */
  readonly units?: Readonly<Record<string, UnitFormat>>;
  /** The current ledger, to say how long a rule's end is away. */
  readonly ledger?: number;
  /** Where the text is read: a page points to its own sections, the command line to its commands. */
  readonly surface?: "command-line" | "web";
}

const limitText = (r: RuleView, opts: PlanTextOptions): string => {
  const p = r.policies.find((x) => x.kind === "spending-limit");
  if (!p || p.limit === undefined) return "";
  const token = r.scope.kind === "call" ? r.scope.contract : undefined;
  const unit = token ? opts.units?.[token] : undefined;
  const amount = unit ? formatUnits(p.limit, unit) : `${p.limit} base units`;
  const period = p.periodLedgers === undefined ? "" : ` per ${p.periodLedgers} ledgers`;
  return `${amount}${period}`;
};

const endText = (r: RuleView, opts: PlanTextOptions): string => {
  if (r.validUntil === null) return "never ends";
  if (opts.ledger === undefined) return `ends at ledger ${r.validUntil}`;
  const left = r.validUntil - opts.ledger;
  return left <= 0
    ? `ended at ledger ${r.validUntil}`
    : `ends at ledger ${r.validUntil} (${approxTime(left * 5)} from now)`;
};

/** One rule in a line. */
export function ruleText(r: RuleView, opts: PlanTextOptions = {}): string {
  const label = opts.label ?? ((s: SignerRef): string => signerLabel(s));
  const lim = limitText(r, opts);
  return `${ruleLabel(r)}: ${r.signers.length} signer${r.signers.length === 1 ? "" : "s"} (${r.signers.map(label).join(", ") || "none"}); needs ${requirementText(r)}${lim ? `; spending limit ${lim}` : ""}; ${endText(r, opts)}`;
}

/** What changed on each rule between two states, one block per rule that changed. */
export function ruleChanges(
  before: readonly RuleView[],
  after: readonly RuleView[],
  opts: PlanTextOptions = {},
): string[] {
  const label = opts.label ?? ((s: SignerRef): string => signerLabel(s));
  const out: string[] = [];
  const ids = [...new Set([...before.map((r) => r.id), ...after.map((r) => r.id)])].sort(
    (a, b) => a - b,
  );
  for (const id of ids) {
    const b = before.find((r) => r.id === id);
    const a = after.find((r) => r.id === id);
    if (b && !a) {
      // On a page a removed standing order is said as what it was: a rule with no signers has no
      // "approvals needed" to quote. The command line's line is unchanged.
      out.push(
        opts.surface === "web" && ordersOf([b])[0]
          ? `  ${ruleLabel(b)}: REMOVED (a standing order: a rule with no signers that pays without anyone's signature; it stops paying)`
          : `  ${ruleLabel(b)}: REMOVED (it had ${b.signers.length} signers, needed ${requirementText(b)})`,
      );
      continue;
    }
    if (!b && a) {
      const held = ordersOf([a])[0];
      const amount = (n: bigint): string => {
        const unit = held ? opts.units?.[held.order.token] : undefined;
        return unit ? formatUnits(n, unit) : `${n} base units`;
      };
      out.push(
        held
          ? `  NEW standing order "${a.name}": ${stateText(held.order, amount)}; the rule ${endText(a, opts)}`
          : `  NEW rule "${a.name}": ${ruleText(a, opts)}`,
      );
      continue;
    }
    if (!b || !a) continue;
    const lines: string[] = [];
    const had = new Set(b.signers.map(signerId));
    const has = new Set(a.signers.map(signerId));
    for (const s of a.signers) if (!had.has(signerId(s))) lines.push(`    + signer ${label(s)}`);
    for (const s of b.signers) if (!has.has(signerId(s))) lines.push(`    - signer ${label(s)}`);
    const rb = requirementText(b);
    const ra = requirementText(a);
    if (rb !== ra) lines.push(`    needs ${rb}  ->  ${ra}`);
    const lb = limitText(b, opts);
    const la = limitText(a, opts);
    if (lb !== la) lines.push(`    spending limit ${lb || "none"}  ->  ${la || "none"}`);
    if (b.validUntil !== a.validUntil) {
      lines.push(`    end: ${endText(b, opts)}  ->  ${endText(a, opts)}`);
    }
    if (lines.length > 0) out.push(`  ${ruleLabel(a)}:`, ...lines);
  }
  return out;
}

const SEVERITY_ORDER: Record<GovernFinding["severity"], number> = {
  critical: 0,
  warning: 1,
  info: 2,
};

export const findingLine = (f: GovernFinding): string =>
  `${f.severity === "critical" ? "CRITICAL" : f.severity === "warning" ? "warning" : "note"}: ${f.message}`;

const EFFECT_WORDS: Record<ImpactItem["effect"], string> = {
  unaffected: "no change",
  "loses-approvals": "LOSES APPROVALS",
  "cannot-run": "CAN NEVER RUN",
  held: "HELD",
  released: "RELEASED",
  revived: "approvals revived",
  "killed-by-sequence": "KILLED",
  unknown: "not judged",
};

/** The impact report as lines: what changes for each open proposal, then how many do not change. */
export function impactLines(
  plan: SmartGovernPlan,
  surface: "command-line" | "web" = "command-line",
): string[] {
  const { impact } = plan;
  if (impact.unavailable) {
    const where =
      surface === "web"
        ? "look at this treasury's Open proposals on its page first"
        : "run carried slots or look in the pool first";
    return [
      `Open proposals: not checked (${impact.unavailable}). A change to the rules can end or hold a proposal that is waiting for approvals; ${where}.`,
    ];
  }
  const affected = impact.items.filter((i) => i.effect !== "unaffected");
  const out: string[] = [];
  if (impact.items.length === 0)
    out.push(
      "Open proposals: none known to the pool, so none it knows of waits on the rules being changed.",
    );
  else {
    out.push(
      `Open proposals known to the pool: ${impact.items.length}; ${affected.length === 0 ? "none is affected by what is judged here (see the notes)" : `${affected.length} affected`}.`,
    );
  }
  for (const i of affected) {
    out.push(
      `  ${i.proposalId.slice(0, 12)}${i.label ? ` "${i.label}"` : ""} (${i.status}): ${EFFECT_WORDS[i.effect]}: ${i.detail}`,
    );
  }
  const same = impact.items.length - affected.length;
  if (same > 0 && affected.length > 0)
    out.push(`  ${same} other${same === 1 ? "" : "s"}: no change.`);
  for (const c of impact.caveats) out.push(`  Note: ${c}`);
  return out;
}

/** The whole preview, in the order a person reads it. */
export function smartPlanText(plan: SmartGovernPlan, opts: PlanTextOptions = {}): string[] {
  const label = opts.label ?? ((s: SignerRef): string => signerLabel(s));
  const via = plan.before.find((r) => r.id === plan.via);
  const out: string[] = [];
  out.push(`Change to the treasury ${plan.account}`, "");
  out.push(
    `${plan.steps.length} call${plan.steps.length === 1 ? "" : "s"}, one transaction each, in this order${plan.reordered ? " (reordered so that every state in between is safe)" : ""}:`,
  );
  for (const [i, s] of plan.steps.entries()) out.push(`  ${i + 1}. ${s.summary}`);
  if (via) {
    out.push(
      "",
      `Authorized by ${ruleLabel(via)}, which needs ${requirementText(via)} (signers: ${via.signers.map(label).join(", ")}).`,
    );
  }
  out.push("", "Rules, now -> after:");
  const changes = ruleChanges(plan.before, plan.after, opts);
  out.push(...(changes.length > 0 ? changes : ["  (no rule changes)"]));
  if (plan.steps.length > 1) {
    out.push(
      "",
      "The calls run one after another. Each state in between was checked for two things: that no rule that works now stops working, and that the rule that authorizes the rest does not need more approvals than it does now. It was not checked who will be left to give those approvals.",
    );
    let prev = plan.before;
    plan.steps.slice(0, -1).forEach((s, i) => {
      const diff = ruleChanges(prev, s.rulesAfter, opts);
      out.push(`After call ${i + 1} alone:`, ...(diff.length > 0 ? diff : ["  (no rule changes)"]));
      prev = s.rulesAfter;
    });
  }
  const govAfter = plan.after.filter((r) => isGovernanceScope(r.scope, plan.account));
  out.push(
    "",
    `Rules that can change the treasury itself after the change: ${govAfter.map((r) => ruleText(r, opts)).join(" | ") || "none"}`,
  );
  out.push(
    "",
    describeActAlone({
      account: plan.account,
      before: {
        ledger: opts.ledger ?? 0,
        wasmHash: "",
        rules: plan.before,
        units: opts.units ?? {},
      },
      after: plan.after,
      ...(opts.label === undefined ? {} : { label: opts.label }),
    }).text,
  );
  const findings = [...plan.findings].sort(
    (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity],
  );
  out.push("", findings.length === 0 ? "Findings: none." : "Findings:");
  for (const f of findings) out.push(`  ${findingLine(f)}`);
  out.push("", ...impactLines(plan, opts.surface));
  return out;
}
