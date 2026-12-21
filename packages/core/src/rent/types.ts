/**
 * Rent of contract entries. A contract's instance, its code and the data it stores are persistent
 * ledger entries with a time to live (TTL). When it runs out the entry is archived: the network will
 * not run a call that needs it until someone pays to restore it. Anyone can extend an entry's TTL.
 * A day holds 17,280 ledgers (`LEDGERS_PER_DAY`, one about every five seconds).
 */
import { LEDGERS_PER_DAY } from "../accounts/template.js";

/** An entry with fewer days than this left counts as "expiring soon". */
export const EXPIRING_SOON_DAYS = 30;
export const EXPIRING_SOON_LEDGERS = EXPIRING_SOON_DAYS * LEDGERS_PER_DAY;

/** The horizon `carried health` and `carried extend` use when no `--days` is given. */
export const DEFAULT_HORIZON_DAYS = 90;

/** The network's base fee for one operation, added to the simulated resource fee. */
export const BASE_FEE_STROOPS = 100n;

export type EntryKind = "contract-instance" | "contract-code" | "contract-data";

/** What a treasury relies on an entry as. */
export type EntryRole =
  "account" | "policy" | "verifier" | "batch" | "token" | "balance" | "storage";

/** `missing`: neither live nor archived, so there is nothing to extend or restore. */
export type EntryState = "live" | "expiring" | "archived" | "missing";

/** A ledger entry named in words: enough for a person to know what it is and for a command to find it. */
export interface EntryRef {
  /** Plain words: "threshold policy", "batch payout contract code". */
  readonly label: string;
  readonly kind: EntryKind;
  /** The contract the entry belongs to (instance and stored data). */
  readonly address?: string;
  /** Hex wasm hash (code entries). */
  readonly codeHash?: string;
  /** The ledger key, XDR base64. */
  readonly keyXdr: string;
}

/** One entry a treasury depends on. */
export interface Dependency extends EntryRef {
  readonly role: EntryRole;
}

export interface EntryHealth extends Dependency {
  readonly state: EntryState;
  /** Last ledger the entry is live for; absent when archived or missing. */
  readonly liveUntil?: number;
  readonly ledgersLeft?: number;
  readonly daysLeft?: number;
}

/** The days a number of ledgers makes. */
export const daysOf = (ledgers: number): number => ledgers / LEDGERS_PER_DAY;

/** Days with one decimal, rounded down: an entry is never written as having time it does not have. */
export const daysText = (days: number): string => (Math.floor(days * 10) / 10).toFixed(1);

/** `days` as ledgers counted from now, rounded up. */
export const ledgersOf = (days: number): number => Math.ceil(days * LEDGERS_PER_DAY);

/** The entry as it was listed, without what was read about it. */
export const dependencyOf = ({
  state: _state,
  liveUntil: _liveUntil,
  ledgersLeft: _ledgersLeft,
  daysLeft: _daysLeft,
  ...dependency
}: EntryHealth): Dependency => dependency;
