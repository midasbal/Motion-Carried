import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { assertPlainText, type KnownPayee } from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import { replaceAtomically } from "./files.js";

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

/**
 * The book's file name is made of the network and the treasury, both typed by the person: each is
 * checked, so a value such as "../../x" can never name a file outside the book's directory.
 */
function file(dir: string, network: string, treasury: string): string {
  if (!/^[a-z]+$/.test(network)) throw new Error(`"${network}" is not a network name.`);
  if (!StrKey.isValidEd25519PublicKey(treasury) && !StrKey.isValidContract(treasury)) {
    throw new Error(`"${treasury}" is not a treasury address (a G or C address).`);
  }
  return join(dir, `${network}-${treasury}.json`);
}

export function loadBook(dir: string, network: string, treasury: string): Book {
  const path = file(dir, network, treasury);
  if (!existsSync(path)) {
    return { format: "motion-carried-payees", version: 1, network, treasury, payees: {} };
  }
  let b: Book;
  try {
    b = JSON.parse(readFileSync(path, "utf8")) as Book;
  } catch (e) {
    throw new Error(`${path} cannot be read as a payee book (${(e as Error).message}).`);
  }
  if (b.format !== "motion-carried-payees" || b.version !== 1 || b.treasury !== treasury) {
    throw new Error(`${path} is not a payee book for this treasury.`);
  }
  return b;
}

export function saveBook(dir: string, book: Book): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  replaceAtomically(file(dir, book.network, book.treasury), `${JSON.stringify(book, null, 2)}\n`);
}

export function withPayee(
  book: Book,
  address: string,
  name: string | undefined,
  now: number,
): Book {
  if (name !== undefined) assertPlainText(name, "A payee name");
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
