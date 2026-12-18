import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { KnownPayee } from "@motion-carried/core";

/**
 * The payee book: names for the addresses a treasury pays, kept on this machine only.
 *
 * The pool's data is public, so a name ("Ana, design contractor") must never go there; the pool
 * only ever sees addresses. The book is a small JSON file per treasury under the user's config
 * directory (mode 600 in a directory of mode 700). The set of addresses a treasury has paid is not
 * a secret and is rebuilt from the pool's executed proposals and the chain; the book adds the names
 * and the addresses this person executed from here.
 */
export interface BookEntry {
  readonly name?: string;
  /** Unix seconds the address was first put in the book. */
  readonly added: number;
}

export interface Book {
  readonly format: "motion-carried-payees";
  readonly version: 1;
  readonly network: string;
  readonly treasury: string;
  readonly payees: Readonly<Record<string, BookEntry>>;
}

export function payeesDirectory(explicit?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (explicit) return explicit;
  if (env.CARRIED_PAYEES_DIR) return env.CARRIED_PAYEES_DIR;
  return join(env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "motion-carried", "payees");
}

const file = (dir: string, network: string, treasury: string): string =>
  join(dir, `${network}-${treasury}.json`);

export function loadBook(dir: string, network: string, treasury: string): Book {
  const path = file(dir, network, treasury);
  if (!existsSync(path)) {
    return { format: "motion-carried-payees", version: 1, network, treasury, payees: {} };
  }
  const b = JSON.parse(readFileSync(path, "utf8")) as Book;
  if (b.format !== "motion-carried-payees" || b.version !== 1 || b.treasury !== treasury) {
    throw new Error(`${path} is not a payee book for this treasury.`);
  }
  return b;
}

export function saveBook(dir: string, book: Book): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = file(dir, book.network, book.treasury);
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(book, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

export function withPayee(
  book: Book,
  address: string,
  name: string | undefined,
  now: number,
): Book {
  const prior = book.payees[address];
  return {
    ...book,
    payees: {
      ...book.payees,
      [address]: {
        added: prior?.added ?? now,
        ...((name ?? prior?.name) ? { name: (name ?? prior?.name) as string } : {}),
      },
    },
  };
}

export function withoutPayee(book: Book, address: string): Book {
  const { [address]: _gone, ...rest } = book.payees;
  return { ...book, payees: rest };
}

export function knownFromBook(book: Book): KnownPayee[] {
  return Object.entries(book.payees).map(([address, e]) => ({
    address,
    source: "book" as const,
    ...(e.name ? { name: e.name } : {}),
  }));
}
