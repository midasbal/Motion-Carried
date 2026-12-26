import { type rpc, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { readContract } from "../chain.js";
import type { NetworkConfig } from "../network.js";
import { address, u32 } from "../scval.js";

/** Seconds per ledger, for turning a ledger distance into a rough wait. */
const SECONDS_PER_LEDGER = 5;

/** Amounts that become free again, with the ledger at which each does. */
export interface Release {
  readonly ledger: number;
  readonly amount: bigint;
}

export interface Headroom {
  readonly limit: bigint;
  readonly periodLedgers: number;
  /** Counted against the limit as of `ledger`. */
  readonly spent: bigint;
  readonly remaining: bigint;
  readonly ledger: number;
  /** Spending that leaves the window later, oldest first. */
  readonly releases: readonly Release[];
  /** How the figure was obtained. */
  readonly source: "policy-history" | "policy-buckets";
}

type Native = Record<string, unknown>;

/**
 * Work out the headroom from the spending limit policy's stored data. Two layouts
 * exist: the one the shared testnet policy uses (a list of dated amounts) and the
 * newer ring of buckets. Anything else is refused rather than guessed.
 */
export function headroomFromPolicyData(data: Native, ledger: number): Headroom {
  const limit = BigInt(data.spending_limit as bigint);
  const period = Number(data.period_ledgers);
  if (Array.isArray(data.spending_history)) {
    // An entry stops counting once ledger - period reaches its ledger.
    const live = (data.spending_history as Native[])
      .map((e) => ({ ledger: Number(e.ledger_sequence), amount: BigInt(e.amount as bigint) }))
      .filter((e) => e.ledger > ledger - period);
    const spent = live.reduce((s, e) => s + e.amount, 0n);
    return {
      limit,
      periodLedgers: period,
      spent,
      remaining: limit - spent,
      ledger,
      releases: live.map((e) => ({ ledger: e.ledger + period, amount: e.amount })),
      source: "policy-history",
    };
  }
  if (Array.isArray(data.buckets)) {
    const width = Number(data.bucket_width);
    const buckets = (data.buckets as bigint[]).map((b) => BigInt(b));
    const len = buckets.length;
    const latest = Number(data.latest_bucket);
    const now = Math.floor(ledger / width);
    const expired = Math.min(Math.max(now - latest, 0), len);
    const start = latest % len;
    for (let i = 1; i <= expired; i++) buckets[(start + i) % len] = 0n;
    const newest = Math.max(latest, now);
    const releases: Release[] = [];
    let spent = 0n;
    for (let k = 0; k < len; k++) {
      const abs = newest - k; // absolute bucket number, newest first
      const amount = buckets[((abs % len) + len) % len] ?? 0n;
      if (amount === 0n || abs < 0) continue;
      spent += amount;
      releases.push({ ledger: (abs + len) * width, amount });
    }
    releases.sort((a, b) => a.ledger - b.ledger);
    return {
      limit,
      periodLedgers: period,
      spent,
      remaining: limit - spent,
      ledger,
      releases,
      source: "policy-buckets",
    };
  }
  throw new Error(
    "The spending limit policy stores its data in a layout this product does not recognize",
  );
}

/** Read the live headroom of a rule from the policy contract's own view function. */
export async function readHeadroom(
  server: rpc.Server,
  network: NetworkConfig,
  p: { policy: string; account: string; ruleId: number; source: string; ledger?: number },
): Promise<Headroom> {
  const data = scValToNative(
    await readContract(server, network, p.source, p.policy, "get_spending_limit_data", [
      u32(p.ruleId),
      address(p.account),
    ]),
  ) as Native;
  const ledger = p.ledger ?? (await server.getLatestLedger()).sequence;
  return headroomFromPolicyData(data, ledger);
}

/**
 * The room a rule would have under another limit. Spending already counted in the period stays
 * counted: a limit change only moves the line it is compared with.
 */
export const headroomWithLimit = (room: Headroom, limit: bigint): Headroom => ({
  ...room,
  limit,
  remaining: limit - room.spent,
});

export interface FitResult {
  readonly fits: boolean;
  /** How much of the payout fits right now. */
  readonly fitsNow: bigint;
  /** Why not, in plain words; empty when it fits. */
  readonly message: string;
  /** When the whole payout would fit again, as a ledger; null when it never can. */
  readonly fitsFromLedger: number | null;
}

const approx = (ledgers: number): string => {
  const seconds = Math.max(0, ledgers) * SECONDS_PER_LEDGER;
  if (seconds < 90) return "within a minute or two";
  if (seconds < 5400) return `in about ${Math.round(seconds / 60)} minutes`;
  return `in about ${(seconds / 3600).toFixed(1)} hours`;
};

/**
 * Compare a whole payout (every chunk together) with the headroom, before anyone
 * signs. Budget is used at authorization, so a payout that would hit the limit
 * partway is refused up front instead of failing on the later chunks.
 */
export interface UnitFormat {
  /** Shown after amounts, for example "XLM". */
  readonly symbol?: string;
  /** Decimal places of the token (7 for XLM). Without it amounts show as base units. */
  readonly decimals?: number;
}

/** The native asset: XLM, seven decimals. */
export const NATIVE_UNIT: UnitFormat = { symbol: "XLM", decimals: 7 };

export function formatUnits(amount: bigint, unit: UnitFormat = {}): string {
  const suffix = unit.symbol ? ` ${unit.symbol}` : unit.decimals === undefined ? " base units" : "";
  if (unit.decimals === undefined || unit.decimals === 0) return `${amount}${suffix}`;
  const negative = amount < 0n;
  const digits = (negative ? -amount : amount).toString().padStart(unit.decimals + 1, "0");
  const whole = digits.slice(0, -unit.decimals);
  const fraction = digits.slice(-unit.decimals).replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}${suffix}`;
}

export function checkPayoutFits(
  headroom: Headroom,
  total: bigint,
  unit: UnitFormat = {},
): FitResult {
  const fmt = (n: bigint): string => formatUnits(n, unit);
  const remaining = headroom.remaining < 0n ? 0n : headroom.remaining;
  if (total <= headroom.remaining) {
    return { fits: true, fitsNow: total, message: "", fitsFromLedger: headroom.ledger };
  }
  if (total > headroom.limit) {
    return {
      fits: false,
      fitsNow: remaining,
      fitsFromLedger: null,
      message: `This payout is ${fmt(total)}, more than the whole limit of ${fmt(headroom.limit)} per window, so it can never be paid in one window. Split it across windows or raise the limit through governance.`,
    };
  }
  // Find when enough earlier spending has left the window.
  let free = headroom.remaining;
  let when: number | null = null;
  for (const r of [...headroom.releases].sort((a, b) => a.ledger - b.ledger)) {
    free += r.amount;
    if (free >= total) {
      when = r.ledger;
      break;
    }
  }
  const wait =
    when === null
      ? ""
      : ` The rest fits ${approx(when - headroom.ledger)} (ledger ${when}), when earlier payments leave the ${headroom.periodLedgers}-ledger window.`;
  return {
    fits: false,
    fitsNow: remaining,
    fitsFromLedger: when,
    message: `This payout is ${fmt(total)} but only ${fmt(remaining)} of the ${fmt(headroom.limit)} limit is free right now, so it would stop partway.${wait}`,
  };
}

/** What a proposal spends under one rule, from the transfers its contexts authorize. */
export interface RuleSpend {
  readonly ruleId: number;
  readonly token: string;
  readonly amount: bigint;
}

/**
 * Add up the token transfers out of the treasury that each rule authorizes, in tree
 * order of the contexts. Only `transfer` from the treasury counts: that is what a
 * spending limit policy meters.
 */
export function spendUnderRules(
  contexts: readonly { contract: string; function: string; args: readonly xdr.ScVal[] }[],
  ruleIds: readonly number[],
  account: string,
): RuleSpend[] {
  const out = new Map<string, RuleSpend>();
  contexts.forEach((c, i) => {
    const ruleId = ruleIds[i];
    if (ruleId === undefined || c.function !== "transfer" || c.args.length !== 3) return;
    const from = c.args[0] ? scValToNative(c.args[0]) : undefined;
    const amount = c.args[2] ? scValToNative(c.args[2]) : undefined;
    if (from !== account || typeof amount !== "bigint") return;
    const key = `${ruleId}:${c.contract}`;
    const prior = out.get(key);
    out.set(key, {
      ruleId,
      token: c.contract,
      amount: (prior?.amount ?? 0n) + amount,
    });
  });
  return [...out.values()];
}
