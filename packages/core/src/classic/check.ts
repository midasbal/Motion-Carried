import type { Horizon } from "@stellar/stellar-sdk";
import type { ClassicAccountInfo, ClassicSignerInfo } from "./threshold.js";

/**
 * A check of a classic account: who can sign, with what weight, what each threshold takes, and a
 * short list of findings. Every finding is arithmetic on the weights and thresholds of the record
 * (plus whether each signer's own account exists); none of it is a judgment about intent. A finding
 * says exactly which numbers it is made of, so it can be checked by hand.
 */
export type CheckSeverity = "critical" | "warning" | "info";

export interface CheckFinding {
  readonly severity: CheckSeverity;
  readonly code:
    | "single-key-controls"
    | "master-key-active"
    | "locked-category"
    | "signers-cannot-change"
    | "signer-without-account"
    | "preimage-signer"
    | "preauth-signer"
    | "hash-signer-controls"
    | "clawback-enabled"
    | "auth-revocable"
    | "auth-required"
    | "auth-immutable"
    | "home-domain"
    | "sponsored-account"
    | "sponsored-signer"
    | "one-key-can-invalidate"
    | "single-key-account"
    | "threshold-order"
    | "no-signers";
  readonly message: string;
}

/**
 * What an account record holds beside signers and thresholds: its authorization flags, home
 * domain and sponsors. Read from Horizon with `loadClassicDetails`.
 */
export interface ClassicAccountDetails {
  readonly flags: {
    readonly authRequired: boolean;
    readonly authRevocable: boolean;
    readonly authImmutable: boolean;
    readonly authClawbackEnabled: boolean;
  };
  /** The home domain the account names; empty when it names none. */
  readonly homeDomain: string;
  /** The account that pays this account's reserve, when sponsored. */
  readonly sponsor?: string;
  /** Signer key to the account that sponsors it, for the signers that are sponsored. */
  readonly signerSponsors: Readonly<Record<string, string>>;
}

/** The part of Horizon's account response this reads; anything missing counts as not set. */
interface HorizonAccountLike {
  readonly flags?: {
    readonly auth_required?: boolean;
    readonly auth_revocable?: boolean;
    readonly auth_immutable?: boolean;
    readonly auth_clawback_enabled?: boolean;
  };
  readonly home_domain?: string;
  readonly sponsor_id?: string;
  readonly signers?: readonly { readonly key: string; readonly sponsor?: string }[];
}

export function classicDetailsFrom(record: HorizonAccountLike): ClassicAccountDetails {
  const f = record.flags ?? {};
  return {
    flags: {
      authRequired: f.auth_required === true,
      authRevocable: f.auth_revocable === true,
      authImmutable: f.auth_immutable === true,
      authClawbackEnabled: f.auth_clawback_enabled === true,
    },
    homeDomain: record.home_domain ?? "",
    ...(record.sponsor_id ? { sponsor: record.sponsor_id } : {}),
    signerSponsors: Object.fromEntries(
      (record.signers ?? []).flatMap((s) => (s.sponsor ? [[s.key, s.sponsor] as const] : [])),
    ),
  };
}

/** Read the flags, home domain and sponsors of an account from Horizon. */
export async function loadClassicDetails(
  horizon: Horizon.Server,
  id: string,
): Promise<ClassicAccountDetails> {
  return classicDetailsFrom((await horizon.loadAccount(id)) as unknown as HorizonAccountLike);
}

/**
 * Whether each ordinary signer's own account exists, looked up a few at a time. A key needs no
 * account to sign, so a missing one is a finding to read, not a failure; any other error is not
 * an answer and leaves that signer out.
 */
export async function signerAccountsExist(
  horizon: Horizon.Server,
  info: ClassicAccountInfo,
): Promise<Record<string, boolean>> {
  const keys = info.signers.filter((s) => s.type === "ed25519_public_key" && s.key !== info.id);
  const exists: Record<string, boolean> = {};
  for (let i = 0; i < keys.length; i += 8) {
    await Promise.all(
      keys.slice(i, i + 8).map(async (s) => {
        try {
          await horizon.loadAccount(s.key);
          exists[s.key] = true;
        } catch (e) {
          if ((e as { response?: { status?: number } }).response?.status === 404) {
            exists[s.key] = false;
          }
        }
      }),
    );
  }
  return exists;
}

export interface CheckSigner {
  readonly key: string;
  readonly weight: number;
  readonly type: string;
  /** This is the account's own key. */
  readonly master: boolean;
  /** False when the key is an ordinary key whose own account is not on the ledger; absent when not checked. */
  readonly accountExists?: boolean;
}

export type Category = "low" | "medium" | "high";

export interface CheckCategory {
  readonly category: Category;
  readonly threshold: number;
  /** What this category covers, in words. */
  readonly covers: string;
  /** The fewest signers whose weights reach the threshold, heaviest first; empty when it cannot be reached. */
  readonly smallest: readonly CheckSigner[];
  /** Signers that reach the threshold alone. */
  readonly alone: readonly CheckSigner[];
}

export interface CheckReport {
  readonly account: string;
  readonly signers: readonly CheckSigner[];
  readonly totalWeight: number;
  readonly categories: readonly CheckCategory[];
  readonly findings: readonly CheckFinding[];
  /** Flags, home domain and sponsors, when they were read. */
  readonly details?: ClassicAccountDetails;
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
export function smallestGroup(signers: readonly CheckSigner[], need: number): CheckSigner[] {
  if (need <= 0) return [];
  const sorted = [...signers].filter((s) => s.weight > 0).sort((a, b) => b.weight - a.weight);
  const out: CheckSigner[] = [];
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

/** A signer named by what it is: a key, the account's own key, a hash signer or a pre-authorized transaction. */
const who = (s: CheckSigner): string => {
  if (s.type === "sha256_hash") return `a hash signer ${short(s.key)} (weight ${s.weight})`;
  if (s.type === "preauth_tx") {
    return `a pre-authorized transaction signer ${short(s.key)} (weight ${s.weight})`;
  }
  return `${s.master ? "the account's own key" : short(s.key)} (weight ${s.weight})`;
};

const isKey = (s: CheckSigner): boolean => s.type === "ed25519_public_key";

/**
 * Examine a classic account. `exists` maps each ordinary signer key to whether an account with that
 * address is on the ledger; leave it out to skip that rule.
 */
export function checkAccount(
  info: ClassicAccountInfo,
  exists?: Readonly<Record<string, boolean>>,
  details?: ClassicAccountDetails,
): CheckReport {
  const signers: CheckSigner[] = info.signers.map((s: ClassicSignerInfo) => ({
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
  const findings: CheckFinding[] = [];
  const summary: string[] = [];
  const thresholds: Record<Category, number> = {
    low: info.thresholds.low,
    medium: info.thresholds.medium,
    high: info.thresholds.high,
  };

  const categories: CheckCategory[] = (["low", "medium", "high"] as const).map((category) => {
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
    const only = active[0] as CheckSigner;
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
        const others = `the other ${active.length - 1} signer${active.length - 1 === 1 ? " does" : "s do"} not decide ${c.covers}`;
        if (isKey(s)) {
          findings.push({
            severity: "critical",
            code: "single-key-controls",
            message: `${who(s)} meets the ${c.category} threshold of ${c.threshold} alone, so ${others}.`,
          });
        } else if (s.type === "sha256_hash") {
          findings.push({
            severity: "critical",
            code: "hash-signer-controls",
            message: `${who(s)} meets the ${c.category} threshold of ${c.threshold} alone. It is not a key: it counts for anyone who knows the secret value behind it, and once that value is revealed in a transaction anyone who saw it can use it again, so ${others}.`,
          });
        } else {
          findings.push({
            severity: "warning",
            code: "preauth-signer",
            message: `${who(s)} meets the ${c.category} threshold of ${c.threshold} alone. It is not a key: it authorizes exactly one prepared transaction and is removed when that runs, so for that one transaction ${others}.`,
          });
        }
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
        message: `${who(s)} is not a key. It counts for anyone who knows the secret value behind it.`,
      });
    }
    if (s.type === "preauth_tx" && s.weight > 0) {
      findings.push({
        severity: "info",
        code: "preauth-signer",
        message: `${who(s)} is not a key. It authorizes exactly one prepared transaction, and is removed when that runs.`,
      });
    }
  }

  // Rule: how few signers can reach the low threshold (a bump-sequence needs only that).
  const low = categories[0] as CheckCategory;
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

  if (details) findings.push(...detailFindings(details, signers));

  const order: Record<CheckSeverity, number> = { critical: 0, warning: 1, info: 2 };
  findings.sort((a, b) => order[a.severity] - order[b.severity]);
  return {
    account: info.id,
    signers,
    totalWeight: total,
    categories,
    findings,
    ...(details ? { details } : {}),
    summary,
  };
}

/** Findings from the flags, home domain and sponsors: what each one allows, in plain words. */
function detailFindings(d: ClassicAccountDetails, signers: readonly CheckSigner[]): CheckFinding[] {
  const out: CheckFinding[] = [];
  const f = d.flags;
  if (f.authClawbackEnabled) {
    out.push({
      severity: "warning",
      code: "clawback-enabled",
      message:
        "Clawback is enabled on this account. For any asset this account issues, it can take that asset back from any holder, without the holder's signature. It does not affect assets this account only holds.",
    });
  }
  if (f.authRevocable) {
    out.push({
      severity: "info",
      code: "auth-revocable",
      message:
        "Authorization is revocable. For any asset this account issues, it can freeze a holder's balance by withdrawing the holder's authorization.",
    });
  }
  if (f.authRequired) {
    out.push({
      severity: "info",
      code: "auth-required",
      message:
        "Authorization is required. A holder of an asset this account issues needs this account's approval before the asset can be held.",
    });
  }
  if (f.authImmutable) {
    out.push({
      severity: f.authClawbackEnabled || f.authRevocable ? "warning" : "info",
      code: "auth-immutable",
      message: `The authorization flags are locked and can never be changed again${
        f.authClawbackEnabled || f.authRevocable
          ? ", so the clawback or revocation above can never be turned off"
          : ", so clawback and revocation can never be turned on later"
      }.`,
    });
  }
  if (d.homeDomain !== "") {
    out.push({
      severity: "info",
      code: "home-domain",
      message: `The account names the home domain ${d.homeDomain}. Wallets and explorers look up its published information there. The name is only a claim by whoever set it: nothing here checks that the domain's owner agrees.`,
    });
  }
  if (d.sponsor) {
    out.push({
      severity: "info",
      code: "sponsored-account",
      message: `This account's reserve is paid by ${d.sponsor}. That account can withdraw the sponsorship, after which this account must hold the reserve itself.`,
    });
  }
  for (const s of signers) {
    const sponsor = d.signerSponsors[s.key];
    if (sponsor) {
      out.push({
        severity: "info",
        code: "sponsored-signer",
        message: `${who(s)} is sponsored by ${sponsor}: that account paid for it to be a signer and can withdraw the sponsorship.`,
      });
    }
  }
  return out;
}

export function renderCheck(r: CheckReport): string {
  const out: string[] = [`Account ${r.account}`, "", "Signers:"];
  for (const s of r.signers) {
    out.push(
      `  weight ${String(s.weight).padStart(3)}  ${s.master ? "the account's own key" : s.key}${s.type === "ed25519_public_key" ? "" : ` (${s.type})`}`,
    );
  }
  if (r.details) out.push("", ...detailLines(r.details));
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

function detailLines(d: ClassicAccountDetails): string[] {
  const on = [
    d.flags.authRequired ? "authorization required" : "",
    d.flags.authRevocable ? "authorization revocable" : "",
    d.flags.authImmutable ? "flags locked (immutable)" : "",
    d.flags.authClawbackEnabled ? "clawback enabled" : "",
  ].filter((x) => x !== "");
  return [
    `Flags: ${on.length === 0 ? "none set" : on.join(", ")}`,
    `Home domain: ${d.homeDomain === "" ? "none" : d.homeDomain}`,
    `Sponsor: ${d.sponsor ?? "none"}`,
  ];
}
