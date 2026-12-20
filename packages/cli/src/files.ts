import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { UsageError } from "./args.js";

/**
 * How the CLI writes a file a person asked for. A file made here is created exclusively (it never
 * replaces one that exists and never writes through a symbolic link, which an exclusive create
 * refuses even when the link is dangling), with mode 600 from the first byte: exports, signature
 * files, bundles, statements and audit packs hold financial data and nothing here is for others
 * to read.
 */
export function writeOutput(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true });
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") {
      throw new UsageError(
        `${path} already exists (or is a link). Nothing was overwritten: remove it or give another file name.`,
      );
    }
    throw e;
  }
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Where this program keeps what it needs to remember between runs but nobody edits: notes of sent transactions, read tokens. */
export function stateDirectory(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CARRIED_STATE_DIR) return env.CARRIED_STATE_DIR;
  return join(env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "motion-carried");
}

/** Refuse early, before anything is signed, an output path that already exists or is a link. */
export function assertFree(path: string): void {
  try {
    lstatSync(path);
  } catch {
    return;
  }
  throw new UsageError(
    `${path} already exists (or is a link). Nothing was overwritten: remove it or give another file name.`,
  );
}

function temporaryNext(path: string): string {
  return join(dirname(path), `.${randomBytes(6).toString("hex")}.tmp`);
}

function writeTemporary(path: string, data: string, mode: number): string {
  const tmp = temporaryNext(path);
  const fd = openSync(
    tmp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    mode,
  );
  try {
    writeSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(tmp, mode);
  return tmp;
}

/**
 * The directory a private file goes in. A directory made here gets mode 700; one that already
 * exists belongs to the person who named it (it may be their home, or a shared folder) and its
 * mode is not touched.
 */
export function ensurePrivateDirectory(dir: string): void {
  if (existsSync(dir)) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

/** Replace a file this program keeps (a book, a list): the new content is complete or the old stays. */
export function replaceAtomically(path: string, data: string, mode = 0o600): void {
  const tmp = writeTemporary(path, data, mode);
  try {
    renameSync(tmp, path);
  } catch (e) {
    unlinkSync(tmp);
    throw e;
  }
}

/**
 * Create a file that must not exist yet, atomically: it appears whole or not at all. The content
 * goes to a temporary file in the same directory (created exclusively), which is then linked to
 * the final name; the link fails if the name is taken, so a concurrent writer is never replaced.
 */
export function createAtomically(path: string, data: string, mode = 0o600): void {
  const tmp = writeTemporary(path, data, mode);
  try {
    linkSync(tmp, path);
  } finally {
    unlinkSync(tmp);
  }
}
