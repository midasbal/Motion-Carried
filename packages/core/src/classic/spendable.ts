// What a classic account can still spend: its balance less its offers' liabilities and the reserve
// its entries hold. One copy, used by creating a multisig, changing signers, the fee payer check
// and the cost check of a smart treasury's payer.
import type { Horizon } from "@stellar/stellar-sdk";
import { readBaseReserve } from "./reserve.js";

export const STROOPS_PER_XLM = 10_000_000n;

/** A balance as Horizon writes it, up to seven places, in stroops. */
export function stroopsOf(text: string | undefined): bigint {
  const [whole = "0", frac = ""] = (text ?? "0").split(".");
  return BigInt(whole) * STROOPS_PER_XLM + BigInt(frac.padEnd(7, "0").slice(0, 7));
}

/** What the reserve and the spendable amount are made of. */
export interface ReserveFacts {
  readonly balance: bigint;
  /** What the account's offers promised to sell, which it cannot spend. */
  readonly selling: bigint;
  /** Entries that hold reserve besides the account itself: subentries and what it sponsors, less what is sponsored for it. */
  readonly entries: number;
}

/** The reserve of the account, with `extra` more entries (each new signer is one). The account itself counts as two. */
export const reserveOf = (f: ReserveFacts, baseReserve: bigint, extra = 0): bigint =>
  (2n + BigInt(f.entries) + BigInt(extra)) * baseReserve;

/** Stroops above the reserve and the offers, with `extra` entries added: negative when it is short. */
export const spendableAboveReserve = (f: ReserveFacts, baseReserve: bigint, extra = 0): bigint =>
  f.balance - f.selling - reserveOf(f, baseReserve, extra);

/** The part of a Horizon account record that decides what the account can still spend. */
export interface SpendableRecord {
  readonly balances?: readonly {
    readonly asset_type: string;
    readonly balance?: string;
    readonly selling_liabilities?: string;
  }[];
  readonly subentry_count?: number;
  readonly num_sponsoring?: number;
  readonly num_sponsored?: number;
}

export function reserveFactsOf(a: SpendableRecord): ReserveFacts {
  const native = a.balances?.find((b) => b.asset_type === "native");
  return {
    balance: stroopsOf(native?.balance),
    selling: stroopsOf(native?.selling_liabilities),
    entries: (a.subentry_count ?? 0) + (a.num_sponsoring ?? 0) - (a.num_sponsored ?? 0),
  };
}

/** Stroops an account holds above its reserve and its offers: what it can still spend. */
export const classicSpendable = (a: SpendableRecord, baseReserve: bigint): bigint =>
  spendableAboveReserve(reserveFactsOf(a), baseReserve);

/** Read an account and say what it can still spend, with the base reserve given or the one the network sets now. */
export async function readClassicSpendable(
  horizon: Horizon.Server,
  id: string,
  baseReserve?: bigint,
): Promise<bigint> {
  const a = (await horizon.loadAccount(id)) as unknown as SpendableRecord;
  return classicSpendable(a, baseReserve ?? (await readBaseReserve(horizon)));
}
