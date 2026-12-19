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
