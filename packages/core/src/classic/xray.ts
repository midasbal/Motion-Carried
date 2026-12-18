import type { ClassicAccountInfo, ClassicSignerInfo } from "./threshold.js";

/**
 * An X-ray of a classic account: who can sign, with what weight, what each threshold takes, and a
 * short list of findings. Every finding is arithmetic on the weights and thresholds of the record
 * (plus whether each signer's own account exists); none of it is a judgment about intent. A finding
 * says exactly which numbers it is made of, so it can be checked by hand.
 */
export type XraySeverity = "critical" | "warning" | "info";

export interface XrayFinding {
  readonly severity: XraySeverity;
  readonly code:
    | "single-key-controls"
    | "master-key-active"
    | "locked-category"
    | "signers-cannot-change"
    | "signer-without-account"
    | "preimage-signer"
    | "preauth-signer"
    | "one-key-can-invalidate"
    | "single-key-account"
    | "threshold-order"
    | "no-signers";
  readonly message: string;
}

export interface XraySigner {
  readonly key: string;
  readonly weight: number;
  readonly type: string;
  /** This is the account's own key. */
  readonly master: boolean;
  /** False when the key is an ordinary key whose own account is not on the ledger; absent when not checked. */
  readonly accountExists?: boolean;
}

export type Category = "low" | "medium" | "high";

export interface XrayCategory {
  readonly category: Category;
  readonly threshold: number;
  /** What this category covers, in words. */
  readonly covers: string;
  /** The fewest signers whose weights reach the threshold, heaviest first; empty when it cannot be reached. */
  readonly smallest: readonly XraySigner[];
  /** Signers that reach the threshold alone. */
  readonly alone: readonly XraySigner[];
}

export interface XrayReport {
  readonly account: string;
  readonly signers: readonly XraySigner[];
  readonly totalWeight: number;
  readonly categories: readonly XrayCategory[];
  readonly findings: readonly XrayFinding[];
  /** Plain sentences, in reading order. */
  readonly summary: readonly string[];
}

const COVERS: Record<Category, string> = {
  low: "allow-trust style changes and bump-sequence",
  medium: "payments and everything not named under low or high",
  high: "changing signers, thresholds and the master weight, and merging the account",
};

const short = (a: string): string => (a.length > 16 ? `${a.slice(0, 6)}...${a.slice(-6)}` : a);

/** The fewest signers (heaviest first) whose weights add up to at least `need`; empty when no group can. */
export function smallestGroup(signers: readonly XraySigner[], need: number): XraySigner[] {
  if (need <= 0) return [];
  const sorted = [...signers].filter((s) => s.weight > 0).sort((a, b) => b.weight - a.weight);
  const out: XraySigner[] = [];
  let sum = 0;
  for (const s of sorted) {
    out.push(s);
    sum += s.weight;
    if (sum >= need) return out;
  }
  return [];
}

const list = (xs: readonly string[]): string =>
  xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;

const who = (s: XraySigner): string =>
  `${s.master ? "the account's own key" : short(s.key)} (weight ${s.weight})`;

/**
 * Examine a classic account. `exists` maps each ordinary signer key to whether an account with that
 * address is on the ledger; leave it out to skip that rule.
 */
export function xrayAccount(
  info: ClassicAccountInfo,
  exists?: Readonly<Record<string, boolean>>,
): XrayReport {
  const signers: XraySigner[] = info.signers.map((s: ClassicSignerInfo) => ({
    key: s.key,
    weight: s.weight,
    type: s.type,
    master: s.key === info.id,
    ...(exists && s.type === "ed25519_public_key" && s.key !== info.id && s.key in exists
      ? { accountExists: exists[s.key] === true }
      : {}),
  }));
  const active = signers.filter((s) => s.weight > 0);
  const total = active.reduce((n, s) => n + s.weight, 0);
  const findings: XrayFinding[] = [];
  const summary: string[] = [];
  const thresholds: Record<Category, number> = {
    low: info.thresholds.low,
    medium: info.thresholds.medium,
    high: info.thresholds.high,
  };

  const categories: XrayCategory[] = (["low", "medium", "high"] as const).map((category) => {
    const threshold = thresholds[category];
    return {
      category,
      threshold,
      covers: COVERS[category],
      smallest: smallestGroup(active, threshold),
      alone: active.filter((s) => s.weight >= threshold),
    };
  });

  const others = active.filter((s) => !s.master);
  summary.push(
    active.length === 0
      ? `${short(info.id)} has no signer with weight above zero.`
      : `${short(info.id)} has ${active.length} signer${active.length === 1 ? "" : "s"} with a total weight of ${total}.`,
  );
  for (const c of categories) {
    const group = c.smallest;
    const need = `${c.threshold}`;
    const how =
      c.threshold === 0
        ? "needs no weight"
        : group.length === 0
          ? `cannot be reached (all signers together weigh ${total})`
          : `is reached by as few as ${group.length} signer${group.length === 1 ? "" : "s"}: ${group.map(who).join(", ")}`;
    summary.push(
      `${c.category[0]?.toUpperCase()}${c.category.slice(1)} threshold ${need} (${c.covers}) ${how}.`,
    );
  }

  if (active.length === 0) {
    findings.push({
      severity: "warning",
      code: "no-signers",
      message: `No signer has a weight above zero, so no transaction can ever be authorized for ${short(info.id)} (the thresholds are ${thresholds.low}, ${thresholds.medium}, ${thresholds.high}). That is permanent, and it is what a locked token issuer does on purpose.`,
    });
  }
  if (active.length === 1) {
    const only = active[0] as XraySigner;
    findings.push({
      severity: "info",
      code: "single-key-account",
      message: `One key, ${who(only)}, is the only signer. Nobody else takes part in any decision.`,
    });
  }

  // Rule: a key alone meets a threshold, although there are other signers.
  if (active.length > 1) {
    for (const c of categories) {
      // The low threshold is read under "one-key-can-invalidate" below.
      if (c.threshold === 0 || c.category === "low") continue;
      for (const s of c.alone) {
        findings.push({
          severity: "critical",
          code: "single-key-controls",
          message: `${who(s)} meets the ${c.category} threshold of ${c.threshold} alone, so the other ${active.length - 1} signer${active.length - 1 === 1 ? " does" : "s do"} not decide ${c.covers}.`,
        });
      }
    }
  }

  // Rule: the master key still has weight next to other signers.
  const master = active.find((s) => s.master);
  if (master && others.length > 0) {
    const reaches = categories
      .filter((c) => c.threshold > 0 && master.weight >= c.threshold)
      .map((c) => c.category);
    findings.push({
      severity: reaches.includes("medium") || reaches.includes("high") ? "critical" : "warning",
      code: "master-key-active",
      message: `The account's own key still has weight ${master.weight} next to ${others.length} other signer${others.length === 1 ? "" : "s"}${reaches.length > 0 ? `, enough alone for ${list(reaches)}` : ""}. Whoever holds that key takes part in every decision; setting its weight to 0 removes it.`,
    });
  }

  // Rule: total weight below a threshold: that category can never be signed.
  for (const c of categories) {
    if (c.threshold > 0 && total < c.threshold) {
      findings.push({
        severity: "warning",
        code: c.category === "high" ? "signers-cannot-change" : "locked-category",
        message:
          c.category === "high"
            ? `All signers together weigh ${total} and the high threshold is ${c.threshold}, so no set of signatures can ever change the signers or thresholds again. That is permanent: a wrong signer can never be removed.`
            : `All signers together weigh ${total} and the ${c.category} threshold is ${c.threshold}, so no set of signatures can ever authorize ${c.covers}.`,
      });
    }
  }

  // Rule: odd threshold order.
  if (thresholds.medium < thresholds.low || thresholds.high < thresholds.medium) {
    findings.push({
      severity: "info",
      code: "threshold-order",
      message: `The thresholds are low ${thresholds.low}, medium ${thresholds.medium}, high ${thresholds.high}: a heavier kind of operation needs less weight than a lighter one.`,
    });
  }

  // Rule: signers whose own account is not on the ledger.
  for (const s of signers) {
    if (s.accountExists === false) {
      findings.push({
        severity: "info",
        code: "signer-without-account",
        message: `${short(s.key)} (weight ${s.weight}) has no account on the ledger. A key needs no account to sign, so this is usual for a key kept only for signing and the signer still counts; it matters only if this was meant to be a funded account.`,
      });
    }
    if (s.type === "sha256_hash" && s.weight > 0) {
      findings.push({
        severity: "warning",
        code: "preimage-signer",
        message: `A hash signer (weight ${s.weight}) counts for anyone who knows the secret value behind it.`,
      });
    }
    if (s.type === "preauth_tx" && s.weight > 0) {
      findings.push({
        severity: "info",
        code: "preauth-signer",
        message: `A pre-authorized transaction signer (weight ${s.weight}) authorizes exactly one prepared transaction, and is removed when that runs.`,
      });
    }
  }

  // Rule: how few signers can reach the low threshold (a bump-sequence needs only that).
  const low = categories[0] as XrayCategory;
  if (active.length > 0 && low.threshold > 0 && low.smallest.length > 0) {
    findings.push({
      severity: low.smallest.length === 1 ? "warning" : "info",
      code: "one-key-can-invalidate",
      message: `${low.smallest.length === 1 ? "One signer" : `${low.smallest.length} signers`} (${low.smallest.map(who).join(", ")}) can reach the low threshold of ${low.threshold}, and a bump-sequence operation needs only that. Such a group can use up the account's next sequence number and so make every prepared transaction on that number unusable, whatever the other signers approved.`,
    });
  } else if (active.length > 0 && low.threshold === 0) {
    findings.push({
      severity: "warning",
      code: "one-key-can-invalidate",
      message:
        "The low threshold is 0, which needs no weight, and a bump-sequence operation needs only the low threshold. Any one signer can use up the account's next sequence number and so make every prepared transaction on that number unusable.",
    });
  }

  const order: Record<XraySeverity, number> = { critical: 0, warning: 1, info: 2 };
  findings.sort((a, b) => order[a.severity] - order[b.severity]);
  return { account: info.id, signers, totalWeight: total, categories, findings, summary };
}

export function renderXray(r: XrayReport): string {
  const out: string[] = [`Account ${r.account}`, "", "Signers:"];
  for (const s of r.signers) {
    out.push(
      `  weight ${String(s.weight).padStart(3)}  ${s.master ? "the account's own key" : s.key}${s.type === "ed25519_public_key" ? "" : ` (${s.type})`}`,
    );
  }
  out.push("", ...r.summary, "");
  if (r.findings.length === 0) out.push("Findings: none.");
  else {
    out.push("Findings:");
    for (const f of r.findings) {
      out.push(
        `  ${f.severity === "critical" ? "CRITICAL" : f.severity === "warning" ? "WARNING " : "NOTE    "} ${f.message}`,
      );
    }
  }
  return out.join("\n");
}
