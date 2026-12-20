// Fixes for the findings of a check: each one is a change of signers or thresholds, drafted as a
// `ClassicGovernChange` and run through the same planner as `carried govern classic` (the lockout
// check, the authorization, the critical findings). Nothing here is sent. A fix is offered only when
// the account it would leave no longer shows the finding it is for; a fix the planner refuses is
// listed with the reason; a finding with no safe automatic fix is named as needing a person.
import {
  type ClassicGovernChange,
  type ClassicGovernPlan,
  ClassicGovernRefused,
  planClassicGovern,
} from "../govern/classic.js";
import { type CheckReport, checkAccount } from "./check.js";
import { strictMajority } from "./multisig.js";
import type { ClassicAccountInfo } from "./threshold.js";

const ED = "ed25519_public_key";

export type FixKind = "master" | "alone" | "low" | "unreachable" | "order";

/** `ready`: it can be proposed. `refused`: the planner refused it (the reasons say why). */
export type FixStatus = "ready" | "refused";

export interface CheckFix {
  /** The number `--fix N` takes; absent on the combined fix, which is `--fix all`. */
  readonly number?: number;
  readonly kind: FixKind | "all";
  readonly status: FixStatus;
  readonly title: string;
  /** The finding codes the account no longer shows (or shows fewer times) after this fix: read from a check of the account it leaves. */
  readonly clears: readonly string[];
  /** The finding codes the account still shows after it, among those it showed before. */
  readonly remains: readonly string[];
  /** The change, one plain line per operation (empty when refused before a plan existed). */
  readonly steps: readonly string[];
  /** Why these numbers, in words. */
  readonly why: string;
  /** Why it was refused, in the planner's words; empty when ready. */
  readonly reasons: readonly string[];
  readonly change: ClassicGovernChange;
  readonly plan?: ClassicGovernPlan;
  /** Named by `--fix all`. */
  readonly combinable: boolean;
}

/** A finding the product cannot fix by itself, and what a person has to do first. */
export interface NeedsPerson {
  readonly code: string;
  /** What is wrong, short. */
  readonly what: string;
  /** What a person must do. */
  readonly next: string;
}

export interface CheckFixes {
  readonly account: string;
  /** Numbered from 1, in the order shown. */
  readonly fixes: readonly CheckFix[];
  /** All the combinable fixes as one transaction, when two or more apply. */
  readonly all?: CheckFix;
  readonly needsPerson: readonly NeedsPerson[];
}

interface Selection {
  readonly master: boolean;
  readonly alone: boolean;
  readonly low: boolean;
  readonly unreachable: boolean;
  readonly order: boolean;
}

const NONE: Selection = {
  master: false,
  alone: false,
  low: false,
  unreachable: false,
  order: false,
};

const ed = (s: { type: string }): boolean => s.type === ED;

/** Keys of an ordinary kind, other than the account's own, that reach the medium or high threshold alone. */
function aloneKeys(report: CheckReport): string[] {
  const active = report.signers.filter((s) => s.weight > 0);
  if (active.length < 2) return [];
  const out = new Set<string>();
  for (const c of report.categories) {
    if (c.category === "low" || c.threshold === 0) continue;
    for (const s of c.alone) if (ed(s) && !s.master) out.add(s.key);
  }
  return [...out];
}

/** Build the change a selection of fixes makes, against the account as it is now. */
function buildChange(info: ClassicAccountInfo, sel: Selection): ClassicGovernChange {
  const kept = info.signers.filter((s) => s.weight > 0 && !(sel.master && s.key === info.id));
  const signing = kept.filter(ed);
  const total = signing.reduce((n, s) => n + s.weight, 0);
  const majority = total > 0 ? strictMajority(total) : 0;
  const t = { ...info.thresholds };
  const cats = ["low", "medium", "high"] as const;

  if (sel.unreachable && total > 0) {
    const all = info.signers.filter((s) => s.weight > 0).reduce((n, s) => n + s.weight, 0);
    for (const c of cats) if (t[c] > 0 && t[c] > all) t[c] = majority;
  }
  if (sel.alone && signing.length > 1) {
    for (const c of ["medium", "high"] as const) {
      if (t[c] > 0 && signing.some((s) => s.key !== info.id && s.weight >= t[c])) {
        t[c] = Math.max(t[c], majority);
      }
    }
  }
  if (sel.low && majority > 0) t.low = Math.max(t.low, majority);
  const moved = cats.some((c) => t[c] !== info.thresholds[c]);
  if (sel.order || moved) {
    t.medium = Math.max(t.medium, t.low);
    t.high = Math.max(t.high, t.medium);
  }

  const thresholds: { low?: number; medium?: number; high?: number } = {};
  for (const c of cats) if (t[c] !== info.thresholds[c]) thresholds[c] = t[c];
  return {
    ...(sel.master ? { masterWeight: 0 } : {}),
    ...(Object.keys(thresholds).length > 0 ? { thresholds } : {}),
  };
}

interface Applicable {
  readonly master: boolean;
  readonly alone: boolean;
  readonly low: boolean;
  readonly unreachable: boolean;
  readonly order: boolean;
  /** Signers whose own account is missing: a note, not a fix. */
  readonly noAccount: readonly string[];
  readonly single: boolean;
  readonly hashOrPreauth: readonly string[];
}

function applicable(report: CheckReport): Applicable {
  const codes = new Set(report.findings.map((f) => f.code));
  const lowOne = report.findings.some(
    (f) => f.code === "one-key-can-invalidate" && f.severity === "warning",
  );
  return {
    master: codes.has("master-key-active"),
    alone: aloneKeys(report).length > 0,
    low: lowOne,
    unreachable: codes.has("locked-category") || codes.has("signers-cannot-change"),
    order: codes.has("threshold-order"),
    noAccount: report.signers
      .filter((s) => ed(s) && !s.master && s.weight > 0 && s.accountExists === false)
      .map((s) => s.key),
    single: codes.has("single-key-account"),
    hashOrPreauth: [
      ...new Set(
        report.findings
          .filter((f) =>
            ["hash-signer-controls", "preimage-signer", "preauth-signer"].includes(f.code),
          )
          .map((f) => f.code),
      ),
    ],
  };
}

const TITLE: Record<FixKind, string> = {
  master: "Switch off the account's own key",
  alone: "Raise the thresholds so no single key decides alone",
  low: "Raise the low threshold so one signer cannot use up the next sequence number",
  unreachable: "Lower a threshold the signers can never reach",
  order: "Put the thresholds in order",
};

/** The finding each kind of fix is for, to name it when the fix cannot be offered. What a fix clears is read from the account it leaves. */
const TARGET: Record<FixKind | "all", string> = {
  master: "master-key-active",
  alone: "single-key-controls",
  low: "one-key-can-invalidate",
  unreachable: "locked-category",
  order: "threshold-order",
  all: "combined",
};

function whyOf(info: ClassicAccountInfo, sel: Selection, change: ClassicGovernChange): string {
  const kept = info.signers.filter(
    (s) => s.weight > 0 && ed(s) && !(sel.master && s.key === info.id),
  );
  const total = kept.reduce((n, s) => n + s.weight, 0);
  const parts: string[] = [];
  if (sel.master) {
    parts.push(
      `With the account's own key at weight 0, only the other ${kept.length} signer${kept.length === 1 ? "" : "s"} (total weight ${total}) take part in decisions, and whoever holds the account's own key can no longer act alone.`,
    );
  }
  if (change.thresholds && (sel.alone || sel.low || sel.unreachable)) {
    parts.push(
      `A threshold chosen here is a strict majority of the total weight ${total}, which is ${strictMajority(total)} (more than half, the same rule \`treasury create classic\` uses), so no single key reaches it and every decision needs agreement.`,
    );
  }
  if (sel.order) {
    parts.push("A heavier kind of operation never needs less weight than a lighter one.");
  }
  return parts.join(" ");
}

/** True when the account left by `after` no longer has what the selection was for. */
function resolved(
  before: ClassicAccountInfo,
  after: ClassicAccountInfo,
  sel: Selection,
): string | undefined {
  const r = checkAccount(after);
  if (sel.master && after.signers.some((s) => s.key === before.id && s.weight > 0)) {
    return "the account's own key still has weight";
  }
  if (sel.alone && aloneKeys(r).length > 0) {
    return "one key's weight is at least half of all the weight, so no threshold below the total keeps it from deciding alone: lowering a weight is a decision about a person";
  }
  if (
    sel.low &&
    r.findings.some((f) => f.code === "one-key-can-invalidate" && f.severity === "warning")
  ) {
    return "one signer still reaches the low threshold alone";
  }
  if (
    sel.unreachable &&
    r.findings.some((f) => ["locked-category", "signers-cannot-change"].includes(f.code))
  ) {
    return "a threshold is still above the total weight";
  }
  if (sel.order && r.findings.some((f) => f.code === "threshold-order")) {
    return "the thresholds are still out of order";
  }
  return undefined;
}

type Draft =
  | { readonly kind: "fix"; readonly fix: Omit<CheckFix, "number"> }
  | { readonly kind: "person"; readonly person: NeedsPerson };

/** How many times each finding code shows in a report. */
function countCodes(r: CheckReport): Map<string, number> {
  const out = new Map<string, number>();
  for (const f of r.findings) out.set(f.code, (out.get(f.code) ?? 0) + 1);
  return out;
}

/**
 * What a fix does to the findings, read from a check of the account it leaves (with the same
 * signer lookups as the check it starts from): the codes that went away or became fewer, and the
 * ones that are still there.
 */
function effectOn(
  report: CheckReport,
  after: ClassicAccountInfo,
): { clears: string[]; remains: string[] } {
  const looked = Object.fromEntries(
    report.signers.flatMap((s) =>
      s.accountExists === undefined ? [] : [[s.key, s.accountExists]],
    ),
  );
  const now = countCodes(checkAccount(after, looked));
  const clears: string[] = [];
  const remains: string[] = [];
  for (const [code, was] of countCodes(report)) {
    if ((now.get(code) ?? 0) < was) clears.push(code);
    if (now.has(code)) remains.push(code);
  }
  return { clears, remains };
}

function draft(
  info: ClassicAccountInfo,
  report: CheckReport,
  sel: Selection,
  kind: FixKind | "all",
  title: string,
  combinable: boolean,
): Draft {
  const change = buildChange(info, sel);
  const why = whyOf(info, sel, change);
  const base = { kind, title, why, change, combinable } as const;
  let plan: ClassicGovernPlan;
  try {
    plan = planClassicGovern(info, change);
  } catch (e) {
    if (e instanceof ClassicGovernRefused) {
      return {
        kind: "fix",
        fix: { ...base, status: "refused", clears: [], remains: [], steps: [], reasons: e.reasons },
      };
    }
    throw e;
  }
  const left = resolved(info, plan.after, sel);
  if (left) {
    return {
      kind: "person",
      person: {
        code: TARGET[kind],
        what: `${title}: the change does not remove the finding, because ${left}.`,
        next: "decide the weights with the signers, then change them with carried govern classic",
      },
    };
  }
  const critical = plan.findings.filter((f) => f.severity === "critical");
  if (critical.length > 0) {
    return {
      kind: "person",
      person: {
        code: TARGET[kind],
        what: `${title}: the change would leave the account one key from loss (${critical.map((f) => f.message).join(" ")})`,
        next: "add a signer first, with carried govern classic, then run the fix again",
      },
    };
  }
  return {
    kind: "fix",
    fix: {
      ...base,
      status: "ready",
      ...effectOn(report, plan.after),
      steps: plan.steps,
      reasons: [],
      plan,
    },
  };
}

/**
 * The fixes for a check. `report` is the check of `info` (made with the signers' accounts looked
 * up, so a dead signer shows). Pure: it reads nothing and sends nothing.
 */
export function draftCheckFixes(info: ClassicAccountInfo, report: CheckReport): CheckFixes {
  const a = applicable(report);
  const fixes: CheckFix[] = [];
  const needsPerson: NeedsPerson[] = [];
  const take = (d: Draft): void => {
    if (d.kind === "fix") fixes.push({ ...d.fix, number: fixes.length + 1 });
    else needsPerson.push(d.person);
  };

  const singles: { kind: FixKind; sel: Selection; combinable: boolean }[] = [];
  if (a.master) singles.push({ kind: "master", sel: { ...NONE, master: true }, combinable: true });
  if (a.alone) singles.push({ kind: "alone", sel: { ...NONE, alone: true }, combinable: true });
  if (a.low) singles.push({ kind: "low", sel: { ...NONE, low: true }, combinable: true });
  if (a.unreachable) {
    singles.push({ kind: "unreachable", sel: { ...NONE, unreachable: true }, combinable: true });
  }
  if (a.order) singles.push({ kind: "order", sel: { ...NONE, order: true }, combinable: true });
  for (const s of singles) take(draft(info, report, s.sel, s.kind, TITLE[s.kind], s.combinable));

  for (const key of a.noAccount) {
    needsPerson.push({
      code: "signer-without-account",
      what: `${key} has no account on the ledger. A key needs no account to sign, so this is usual for a key kept only for signing, and not a fault.`,
      next: `remove it only if nobody holds that key (removing a key somebody holds takes their vote away): carried govern classic ${info.id} --remove-signer ${key}`,
    });
  }

  if (a.single) {
    needsPerson.push({
      code: "single-key-account",
      what: "One key is the only signer, so nobody else takes part in any decision.",
      next: "add a signer first: carried govern classic ADDRESS --add-signer G...:1, then run the check again",
    });
  }
  for (const code of a.hashOrPreauth) {
    needsPerson.push({
      code,
      what:
        code === "preauth-signer"
          ? "A pre-authorized transaction signer is not a key and goes away when its transaction runs."
          : "A hash signer counts for anyone who knows the secret value behind it.",
      next: "needs a person: carried govern classic changes ordinary keys only, so remove it with a transaction made outside carried",
    });
  }

  const combo = singles.filter((s) => s.combinable);
  let all: CheckFix | undefined;
  if (combo.length >= 2) {
    const sel: Selection = {
      master: combo.some((s) => s.kind === "master"),
      alone: combo.some((s) => s.kind === "alone"),
      low: combo.some((s) => s.kind === "low"),
      unreachable: combo.some((s) => s.kind === "unreachable"),
      order: combo.some((s) => s.kind === "order"),
    };
    const d = draft(
      info,
      report,
      sel,
      "all",
      "All of the fixes above that can be combined, in one transaction",
      true,
    );
    if (d.kind === "fix") all = { ...d.fix };
    else
      needsPerson.push({
        ...d.person,
        code: "combined",
        what: `The fixes cannot be combined: ${d.person.what}`,
      });
  }
  return { account: info.id, fixes, ...(all ? { all } : {}), needsPerson };
}

/** The ClassicGovernChange options of a fix, as `carried govern classic` takes them. */
export function fixAsGovernArgs(
  change: ClassicGovernChange,
): Record<string, string | number | string[]> {
  const o: Record<string, string | number | string[]> = {};
  if (change.thresholds?.low !== undefined) o.low = change.thresholds.low;
  if (change.thresholds?.medium !== undefined) o.medium = change.thresholds.medium;
  if (change.thresholds?.high !== undefined) o.high = change.thresholds.high;
  if (change.masterWeight !== undefined) o["master-weight"] = change.masterWeight;
  if ((change.removeSigners ?? []).length > 0)
    o["remove-signer"] = [...(change.removeSigners ?? [])];
  if ((change.addSigners ?? []).length > 0) {
    o["add-signer"] = (change.addSigners ?? []).map((s) => `${s.key}:${s.weight}`);
  }
  if ((change.setWeights ?? []).length > 0) {
    o["set-weight"] = (change.setWeights ?? []).map((s) => `${s.key}:${s.weight}`);
  }
  return o;
}

/** The list of fixes in plain words, for `carried check ADDRESS --fix`. */
export function renderCheckFixes(f: CheckFixes): string {
  const out: string[] = [];
  const block = (fix: CheckFix, label: string): void => {
    out.push(`${label}  ${fix.title}${fix.status === "refused" ? "  (REFUSED, see below)" : ""}`);
    if (fix.status === "refused") {
      for (const r of fix.reasons) out.push(`     Refused: ${r}`);
    } else {
      out.push(`     Clears: ${fix.clears.length > 0 ? fix.clears.join(", ") : "nothing"}`);
      if (fix.remains.length > 0)
        out.push(`     Still shown afterwards: ${fix.remains.join(", ")}`);
      for (const s of fix.steps) out.push(`     ${s}`);
      if (fix.why) out.push(`     Why: ${fix.why}`);
    }
    out.push("");
  };
  if (f.fixes.length === 0 && !f.all) out.push("No fix can be drafted for this account.", "");
  for (const fix of f.fixes) block(fix, `${String(fix.number).padStart(3)}.`);
  if (f.all) block(f.all, " all.");
  if (f.needsPerson.length > 0) {
    out.push("Needs a person:");
    for (const p of f.needsPerson) out.push(`  ${p.code}: ${p.what} ${p.next}.`);
    out.push("");
  }
  if (f.fixes.length > 0 || f.all) {
    out.push(
      "Draft one with: carried check ADDRESS --fix N --key NAME (add --dry-run to see the whole preview and post nothing).",
    );
  }
  return out.join("\n");
}
