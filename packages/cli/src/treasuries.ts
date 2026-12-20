// The treasuries a person works with, remembered on this machine only (never sent to a pool).
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { replaceAtomically } from "./files.js";
import { payeesDirectory } from "./payees.js";

export interface TreasuryEntry {
  readonly network: string;
  readonly address: string;
  readonly name?: string;
  readonly added: number;
}

/** The list sits inside the directory a person names, so a named directory never reads or writes anything outside it. */
const listFile = (dir: string): string => join(dir, "treasuries.json");

/**
 * The list a person made before it moved into the payee directory sat one level above the default
 * one. It is read only when the default directory has no list yet, and the next change writes the
 * new place; the old file is left alone.
 */
const legacyListFile = (dir: string): string | undefined =>
  dir === payeesDirectory() ? join(dir, "..", "treasuries.json") : undefined;

/** The list is a few lines per treasury; anything near this size is not one. */
const MAX_LIST_BYTES = 1024 * 1024;

const isEntry = (e: unknown): e is TreasuryEntry => {
  if (typeof e !== "object" || e === null) return false;
  const t = e as Record<string, unknown>;
  return (
    typeof t.network === "string" &&
    typeof t.address === "string" &&
    typeof t.added === "number" &&
    (t.name === undefined || typeof t.name === "string")
  );
};

/**
 * The remembered treasuries. A list that is too large, is not JSON or is not a list of treasuries
 * is a plain error naming the file: it is never read as empty, because adding a treasury would then
 * write over entries a person could still repair by hand.
 */
export function readTreasuries(dir: string): TreasuryEntry[] {
  const own = listFile(dir);
  const legacy = legacyListFile(dir);
  const f = !existsSync(own) && legacy !== undefined && existsSync(legacy) ? legacy : own;
  if (!existsSync(f)) return [];
  const unreadable = (why: string): Error =>
    new Error(
      `The list of treasuries ${f} could not be read (${why}). Fix or move that file and run the command again; nothing in it was changed.`,
    );
  if (statSync(f).size > MAX_LIST_BYTES) throw unreadable("it is far larger than such a list");
  let j: unknown;
  try {
    j = JSON.parse(readFileSync(f, "utf8"));
  } catch (e) {
    throw unreadable(e instanceof Error ? e.message : String(e));
  }
  const list = (j as { treasuries?: unknown } | null)?.treasuries;
  if (list === undefined) return [];
  if (!Array.isArray(list) || !list.every(isEntry)) {
    throw unreadable('"treasuries" is not a list of treasuries');
  }
  return list;
}

/** Add a treasury, replacing an earlier entry for the same address on the same network. */
export function rememberTreasury(dir: string, entry: TreasuryEntry): void {
  const list = readTreasuries(dir).filter(
    (t) => !(t.address === entry.address && t.network === entry.network),
  );
  list.push(entry);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  replaceAtomically(listFile(dir), `${JSON.stringify({ treasuries: list }, null, 2)}\n`);
}

/** Remember a treasury where the caller must not stop on a failure: says why it could not, or nothing. */
export function tryRememberTreasury(dir: string, entry: TreasuryEntry): string | undefined {
  try {
    rememberTreasury(dir, entry);
    return undefined;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

// ------------------------------------------------------------------------------- what the chain says

/** One finding, as `treasury list --json` carries it. */
export interface ListedFinding {
  readonly code: string;
  readonly severity: string;
  readonly message: string;
}

/**
 * What the chain says about a remembered treasury: whether it is safe to fund and why not.
 * `safeToFund` is null when it was not read (offline, another network, an error): then `note` says why.
 */
export interface TreasuryStatus {
  readonly safeToFund: boolean | null;
  /** One line to print next to the treasury, when there is something to say. */
  readonly mark?: string;
  readonly findings: readonly ListedFinding[];
  readonly note?: string;
}

/**
 * A smart treasury from the findings of its rules. It is not safe to fund while the setup rule 0
 * still stands (whoever holds that Default rule can do everything governance can, with no spending
 * limit, however many approvals it needs) or while any finding is an error.
 */
export function smartStatus(
  address: string,
  findings: readonly { code: string; severity: string; message: string }[],
): TreasuryStatus {
  const listed = findings.map((f) => ({ code: f.code, severity: f.severity, message: f.message }));
  const bootstrap = listed.some((f) => f.code.startsWith("bootstrap-rule-"));
  const error = listed.find((f) => f.severity === "error");
  const mark = bootstrap
    ? `NOT SAFE TO FUND: setup rule 0 still stands (carried govern remove-rule ${address} --rule 0 --key NAME)`
    : error
      ? `NOT SAFE TO FUND: ${error.message}`
      : undefined;
  return {
    safeToFund: mark === undefined,
    ...(mark ? { mark } : {}),
    findings: listed,
  };
}

/**
 * A classic account from its check: a critical finding (one key that decides alone, the account's own
 * key still counting) makes it not safe to fund, and its message is the headline.
 */
export function classicStatus(
  findings: readonly { code: string; severity: string; message: string }[],
): TreasuryStatus {
  const listed = findings.map((f) => ({ code: f.code, severity: f.severity, message: f.message }));
  const critical = listed.find((f) => f.severity === "critical");
  return {
    safeToFund: critical === undefined,
    ...(critical ? { mark: `NOT SAFE TO FUND: ${critical.message}` } : {}),
    findings: listed,
  };
}

export const unreadStatus = (note: string): TreasuryStatus => ({
  safeToFund: null,
  findings: [],
  note,
});
