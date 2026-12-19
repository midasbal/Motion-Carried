// The treasuries a person works with, remembered on this machine only (never sent to a pool).
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { replaceAtomically } from "./files.js";

export interface TreasuryEntry {
  readonly network: string;
  readonly address: string;
  readonly name?: string;
  readonly added: number;
}

/** The list sits next to the payee books: one level above their directory. */
const listFile = (dir: string): string => join(dir, "..", "treasuries.json");

export function readTreasuries(dir: string): TreasuryEntry[] {
  const f = listFile(dir);
  if (!existsSync(f)) return [];
  const j = JSON.parse(readFileSync(f, "utf8")) as { treasuries?: TreasuryEntry[] };
  return j.treasuries ?? [];
}

/** Add a treasury, replacing an earlier entry for the same address on the same network. */
export function rememberTreasury(dir: string, entry: TreasuryEntry): void {
  const list = readTreasuries(dir).filter(
    (t) => !(t.address === entry.address && t.network === entry.network),
  );
  list.push(entry);
  mkdirSync(join(dir, ".."), { recursive: true, mode: 0o700 });
  replaceAtomically(listFile(dir), `${JSON.stringify({ treasuries: list }, null, 2)}\n`);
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
 * A smart treasury from the findings of its rules. While the setup rule 0 still stands needing fewer
 * approvals than governance (the handover state `treasury create smart` leaves), it is not safe to
 * fund: whoever holds that rule can do everything governance can, with no spending limit.
 */
export function smartStatus(
  address: string,
  findings: readonly { code: string; severity: string; message: string }[],
): TreasuryStatus {
  const listed = findings.map((f) => ({ code: f.code, severity: f.severity, message: f.message }));
  const bootstrap = listed.some((f) => f.code === "bootstrap-rule-weaker");
  return {
    safeToFund: !bootstrap,
    ...(bootstrap
      ? {
          mark: `NOT SAFE TO FUND: setup rule 0 still stands (carried govern remove-rule ${address} --rule 0 --key NAME)`,
        }
      : {}),
    findings: listed,
  };
}

/**
 * A classic account from its X-ray: a critical finding (one key that decides alone, the account's own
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
