// A classic multisig account used as one member of a smart treasury (the bridge, lite): what its
// own keys and thresholds mean there, and what a person should know cannot carry over. Nothing moves.
import type { Horizon } from "@stellar/stellar-sdk";
import type { GovernFinding } from "../govern/types.js";
import { reachable, signingWeight } from "./authority.js";
import { type ClassicAccountDetails, checkAccount, classicDetailsFrom } from "./check.js";
import type { ClassicAccountInfo } from "./threshold.js";

export interface ClassicMemberPlan {
  readonly address: string;
  readonly signers: readonly { readonly key: string; readonly weight: number }[];
  readonly masterWeight: number;
  readonly thresholds: { readonly low: number; readonly medium: number; readonly high: number };
  /** The threshold the host applies when this account signs as a Delegated signer (observed: medium). */
  readonly appliedThreshold: number;
  /** Whether the keys it holds can reach that threshold at all. */
  readonly reachable: boolean;
  /** Plain words, one line each, for the create plan. */
  readonly lines: readonly string[];
  readonly findings: readonly GovernFinding[];
}

export interface CarryOverReport {
  readonly address: string;
  /** What stays exactly where it is: the account remains the member container. */
  readonly stays: readonly string[];
  /** What cannot carry over, one entry per kind, with how many there are on the account. */
  readonly cannotCarry: readonly {
    readonly item: string;
    readonly count: number;
    /** True when the count stopped at a page limit, so there may be more. */
    readonly capped: boolean;
    readonly detail: string;
  }[];
  readonly lines: readonly string[];
}

/** A count read from a list that stops at a page: `capped` says there may be more. */
export interface CountedRead {
  readonly count: number;
  readonly capped: boolean;
}

/** The part of Horizon's account record the report reads; anything missing counts as none. */
export interface ClassicAccountRecord {
  readonly balances?: readonly {
    readonly asset_type: string;
    readonly balance?: string;
    readonly asset_code?: string;
  }[];
  readonly subentry_count?: number;
  readonly num_sponsoring?: number;
  readonly num_sponsored?: number;
  readonly data_attr?: Readonly<Record<string, string>>;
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

/** Everything the two reports are made from, read once. */
export interface ClassicMemberFacts {
  readonly info: ClassicAccountInfo;
  readonly record: ClassicAccountRecord;
  /** Open offers, claimable balances the account can claim, and transactions in its history. */
  readonly offers: CountedRead;
  readonly claimable: CountedRead;
  readonly transactions: CountedRead;
}

/** How many of each Horizon list is read: enough to count honestly, small enough to be one call. */
const PAGE = 200;

/** Read an account and the lists a carry-over report counts. A missing account says so plainly. */
export async function readClassicMemberFacts(
  horizon: Horizon.Server,
  address: string,
): Promise<ClassicMemberFacts> {
  let a: Awaited<ReturnType<Horizon.Server["loadAccount"]>>;
  try {
    a = await horizon.loadAccount(address);
  } catch (e) {
    if ((e as { response?: { status?: number } }).response?.status === 404) {
      throw new Error(
        `${address} does not exist on this network (it was never created, or it was merged).`,
      );
    }
    throw e;
  }
  const counted = async (
    read: () => Promise<{ records: readonly unknown[] }>,
  ): Promise<CountedRead> => {
    const r = await read();
    return { count: r.records.length, capped: r.records.length >= PAGE };
  };
  const [offers, claimable, transactions] = await Promise.all([
    counted(() => horizon.offers().forAccount(address).limit(PAGE).call()),
    counted(() => horizon.claimableBalances().claimant(address).limit(PAGE).call()),
    counted(() => horizon.transactions().forAccount(address).limit(PAGE).call()),
  ]);
  return {
    info: {
      id: a.accountId(),
      signers: a.signers.map((s) => ({ key: s.key, weight: s.weight, type: s.type })),
      thresholds: {
        low: a.thresholds.low_threshold,
        medium: a.thresholds.med_threshold,
        high: a.thresholds.high_threshold,
      },
    },
    record: a as unknown as ClassicAccountRecord,
    offers,
    claimable,
    transactions,
  };
}

const ED = "ed25519_public_key";

/**
 * What a classic multisig account is as one Delegated signer of a smart treasury, from its own
 * record. The host applies the account's MEDIUM threshold to the signatures given for it (observed
 * on the test network: with low 1, medium 2, high 3, one key was refused and two were accepted), so
 * that threshold is what the member needs; its low and high thresholds do not apply.
 */
export function memberPlanFrom(info: ClassicAccountInfo): ClassicMemberPlan {
  const address = info.id;
  const keys = info.signers.filter((s) => s.type === ED && s.weight > 0);
  const notKeys = info.signers.filter((s) => s.type !== ED && s.weight > 0);
  const total = signingWeight(info.signers);
  const applied = info.thresholds.medium;
  const meetsThreshold = reachable(total, applied);
  const master = info.signers.find((s) => s.key === address);
  const masterWeight = master?.weight ?? 0;
  const findings: GovernFinding[] = [];

  if (!meetsThreshold) {
    findings.push({
      code: "classic-member-unreachable",
      severity: "critical",
      message: `${address} could never approve anything as a member: its keys weigh ${total} together and its medium threshold, the one that applies, is ${applied}. Fix that account's thresholds or signers first, or do not use it as a signer.`,
    });
  } else {
    if (applied === 0) {
      findings.push({
        code: "classic-member-zero-threshold",
        severity: "warning",
        message: `${address} has a medium threshold of 0. The product has only observed delegates whose threshold is above 0, so how a threshold of 0 is judged is not known here: raise it.`,
      });
    }
    const lossBreaks = keys.filter((k) => total - k.weight < applied);
    if (keys.length > 1 && lossBreaks.length > 0) {
      findings.push({
        code: "classic-member-one-key-loss",
        severity: "warning",
        message: `Losing ${lossBreaks.length === keys.length ? "any one of its keys" : `one of ${lossBreaks.length} of its keys`} would leave ${address} unable to approve (its keys weigh ${total}, it needs ${applied}), and so leave the smart treasury without this member.`,
      });
    }
    const alone = keys.filter((k) => k.weight >= applied);
    if (keys.length > 1 && alone.length > 0) {
      findings.push({
        code: "classic-member-one-key-decides",
        severity: "warning",
        message: `One key of ${address} (weight ${(alone[0] as { weight: number }).weight}) meets its medium threshold of ${applied} alone, so that one key decides for this member although the account has ${keys.length} signers.`,
      });
    }
    if (keys.length === 1) {
      findings.push({
        code: "classic-member-single-key",
        severity: "info",
        message: `${address} has one signing key. That is allowed, and that one key alone decides for this member.`,
      });
    }
  }
  if (notKeys.length > 0) {
    findings.push({
      code: "classic-member-non-key-signers",
      severity: "info",
      message: `${address} also has ${notKeys.length} signer${notKeys.length === 1 ? "" : "s"} that is not a key (a hash or pre-authorized transaction). Those cannot give an approval and are not counted.`,
    });
  }
  findings.push({
    code: "classic-member-threshold",
    severity: "info",
    message: `As a member ${address} approves with its medium threshold, ${applied}. Its low (${info.thresholds.low}) and high (${info.thresholds.high}) thresholds do not apply there.`,
  });
  const order = { critical: 0, warning: 1, info: 2 } as const;
  findings.sort((a, b) => order[a.severity] - order[b.severity]);

  const lines = [
    `Member ${address} (a classic multisig account, one Delegated signer of the treasury):`,
    ...info.signers
      .filter((s) => s.weight > 0)
      .map(
        (s) =>
          `  weight ${String(s.weight).padStart(3)}  ${s.key}${s.type === ED ? "" : ` (${s.type}, cannot approve)`}${s.key === address ? "  (the account's own key)" : ""}`,
      ),
    `  thresholds low ${info.thresholds.low}, medium ${info.thresholds.medium}, high ${info.thresholds.high}; the medium threshold (${applied}) applies to this member's approvals.`,
    meetsThreshold
      ? `  Its keys weigh ${total} together, so ${applied === 0 ? "its threshold needs no weight" : `${smallestCount(keys, applied)} of its keys are needed for one approval`}.`
      : `  Its keys weigh ${total} together: the threshold is out of reach.`,
    `  Whoever changes this account's own signers or thresholds changes this member's power at once, with no approval from the smart treasury.`,
  ];

  return {
    address,
    signers: info.signers
      .filter((s) => s.weight > 0)
      .map((s) => ({ key: s.key, weight: s.weight })),
    masterWeight,
    thresholds: { ...info.thresholds },
    appliedThreshold: applied,
    reachable: meetsThreshold,
    lines,
    findings,
  };
}

/** The fewest of the keys (heaviest first) whose weights reach the threshold. */
function smallestCount(keys: readonly { weight: number }[], need: number): number {
  let sum = 0;
  let n = 0;
  for (const k of [...keys].sort((a, b) => b.weight - a.weight)) {
    n += 1;
    sum += k.weight;
    if (sum >= need) return n;
  }
  return n;
}

export async function planClassicMember(
  horizon: Horizon.Server,
  address: string,
): Promise<ClassicMemberPlan> {
  return memberPlanFrom((await readClassicMemberFacts(horizon, address)).info);
}

const plural = (n: number, one: string, many = `${one}s`): string => (n === 1 ? one : many);
const atLeast = (c: CountedRead): string => (c.capped ? `${c.count} or more` : `${c.count}`);

/**
 * The dry-run report: what stays where it is and what a smart treasury does not inherit when this
 * account becomes one of its members. Built on the account as the check reads it. Nothing moves: no
 * balance, no history, no setting.
 */
export function carryOverFrom(facts: ClassicMemberFacts): CarryOverReport {
  const { info, record } = facts;
  const address = info.id;
  const details: ClassicAccountDetails = classicDetailsFrom(record);
  const xr = checkAccount(info, undefined, details);
  const dataEntries = Object.keys(record.data_attr ?? {}).length;
  const balances = record.balances ?? [];
  const trustlines = balances.filter((b) => b.asset_type !== "native");
  const held = balances.filter((b) => Number(b.balance ?? "0") > 0);
  const sponsoring = record.num_sponsoring ?? 0;
  const sponsored = record.num_sponsored ?? 0;
  const flagNames = [
    details.flags.authRequired ? "authorization required" : "",
    details.flags.authRevocable ? "authorization revocable" : "",
    details.flags.authImmutable ? "flags locked" : "",
    details.flags.authClawbackEnabled ? "clawback enabled" : "",
  ].filter((x) => x !== "");

  const stays: string[] = [
    `The account ${address} itself: it stays on the ledger exactly as it is and remains the member container.`,
    `Its ${xr.signers.filter((s) => s.weight > 0).length} signer${xr.signers.filter((s) => s.weight > 0).length === 1 ? "" : "s"} and thresholds (low ${info.thresholds.low}, medium ${info.thresholds.medium}, high ${info.thresholds.high}): they keep deciding for it, and for its member approvals.`,
    "Its transaction history, offers, trustlines, data entries, sponsorships, claimable balances, flags and home domain.",
    "Its XLM and every asset it holds. Nothing is sent anywhere.",
  ];

  const cannotCarry: { item: string; count: number; capped: boolean; detail: string }[] = [
    {
      item: "transaction history",
      count: facts.transactions.count,
      capped: facts.transactions.capped,
      detail: `${atLeast(facts.transactions)} transaction${facts.transactions.count === 1 ? "" : "s"} in this account's history. The smart treasury is a new account with its own history: its books start at its creation and never include this account's past.`,
    },
    {
      item: "open offers",
      count: facts.offers.count,
      capped: facts.offers.capped,
      detail: `${atLeast(facts.offers)} open ${plural(facts.offers.count, "offer")} on the exchange. They stay on this account; the smart treasury has no offers.`,
    },
    {
      item: "trustlines",
      count: trustlines.length,
      capped: false,
      detail: `${trustlines.length} ${plural(trustlines.length, "trustline")}. A smart treasury holds an issued asset through that asset's contract, with its own balance, so a trustline here gives it nothing and its balance is not moved.`,
    },
    {
      item: "data entries",
      count: dataEntries,
      capped: false,
      detail: `${dataEntries} data ${plural(dataEntries, "entry", "entries")}. They stay on this account (anything that reads them must keep reading this account).`,
    },
    {
      item: "sponsorships",
      count: sponsoring + sponsored + (record.sponsor_id ? 1 : 0),
      capped: false,
      detail: `${sponsoring} ${plural(sponsoring, "reserve")} this account sponsors for others, ${sponsored} ${plural(sponsored, "reserve")} sponsored for it${record.sponsor_id ? `, and the account itself is sponsored by ${record.sponsor_id}` : ""}. Sponsorships belong to this account and stay with it.`,
    },
    {
      item: "claimable balances",
      count: facts.claimable.count,
      capped: facts.claimable.capped,
      detail: `${atLeast(facts.claimable)} claimable ${plural(facts.claimable.count, "balance")} this account can claim. The claim belongs to this account and stays with it; a balance with other claimants can be claimed by them too.`,
    },
    {
      item: "account flags",
      count: flagNames.length,
      capped: false,
      detail:
        flagNames.length === 0
          ? "No authorization or clawback flags are set."
          : `Flags set: ${flagNames.join(", ")}. A smart treasury has no such flags: they affect only assets this account issues, which stays so.`,
    },
    {
      item: "home domain",
      count: details.homeDomain === "" ? 0 : 1,
      capped: false,
      detail:
        details.homeDomain === ""
          ? "No home domain is set."
          : `The home domain ${details.homeDomain} is set on this account and is not given to the smart treasury.`,
    },
    {
      item: "sequence-number proposals",
      count: 0,
      capped: false,
      detail:
        "Classic proposals use this account's sequence numbers and live in the pool, not on the chain, so they are not counted here. They do not carry over: a smart treasury's proposals are separate, and a classic proposal stays a proposal of this account.",
    },
    {
      item: "balances",
      count: held.length,
      capped: false,
      detail: `${held.length} ${plural(held.length, "balance")} held (XLM and assets). Nothing is moved: the smart treasury starts empty and is funded by an ordinary transfer when its signers decide to.`,
    },
  ];

  const lines = [
    `Carry-over report for ${address}. Nothing moves: the old account stays as the member container.`,
    "",
    "Stays where it is:",
    ...stays.map((s) => `  ${s}`),
    "",
    "Does not carry over to the smart treasury:",
    ...cannotCarry.map((c) => `  ${c.item}: ${c.detail}`),
    "",
    ...xr.summary,
  ];
  return { address, stays, cannotCarry, lines };
}

export async function carryOverReport(
  horizon: Horizon.Server,
  address: string,
): Promise<CarryOverReport> {
  return carryOverFrom(await readClassicMemberFacts(horizon, address));
}
