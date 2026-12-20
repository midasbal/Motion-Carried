import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  networkByName,
  PROPOSAL_ID_PATTERN,
  type Proposal,
  parseSentRecord,
  type SentRecord,
  sentRecordOf,
} from "@motion-carried/core";
import { ensurePrivateDirectory } from "./files.js";

/**
 * The record of transactions this machine sent, kept so that after a crash or a timeout the next
 * `execute` can settle them from the chain before it sends anything.
 *
 * One small file per proposal and chunk, written before the transaction is sent (mode 600, in a
 * directory of mode 700, replaced atomically). It is for recovery only. A second payment is
 * prevented by the network (a smart chunk's authorization nonce, a classic transaction's sequence
 * number), so a lost or stale file costs a wait or a fee and never money twice.
 */
export function sentDirectory(explicit?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (explicit) return explicit;
  if (env.CARRIED_STATE_DIR) return join(env.CARRIED_STATE_DIR, "sent");
  return join(env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "motion-carried", "sent");
}

/** The network enters a file name, so only the two known names are accepted: nothing can climb out of the directory. */
const fileOf = (dir: string, r: Pick<SentRecord, "network" | "proposal" | "chunk">): string =>
  join(dir, `${networkByName(r.network).name}-${r.proposal}-${r.chunk}.json`);

/** Write a file that does not follow a link, with mode 600, and move it into place in one step. */
function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  // "wx": create exclusively, so a planted link or file at the temporary path is never written through.
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

export function saveSent(dir: string, r: SentRecord): void {
  ensurePrivateDirectory(dir);
  writeAtomic(fileOf(dir, r), `${JSON.stringify(r, null, 2)}\n`);
}

export function removeSent(
  dir: string,
  r: Pick<SentRecord, "network" | "proposal" | "chunk">,
): void {
  rmSync(fileOf(dir, r), { force: true });
}

export interface LoadedSent {
  readonly records: readonly SentRecord[];
  /** Files that look like records of this proposal but could not be read; they are left alone. */
  readonly unreadable: readonly string[];
}

/** The records of one proposal on one network. A file that cannot be read never hides the others. */
export function loadSent(dir: string, network: string, proposal: string): LoadedSent {
  if (!PROPOSAL_ID_PATTERN.test(proposal) || !existsSync(dir)) {
    return { records: [], unreadable: [] };
  }
  const records: SentRecord[] = [];
  const unreadable: string[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(`${network}-${proposal}-`) || !name.endsWith(".json")) continue;
    try {
      const r = parseSentRecord(readFileSync(join(dir, name), "utf8"));
      if (r.proposal === proposal && r.network === network) records.push(r);
      else unreadable.push(name);
    } catch {
      unreadable.push(name);
    }
  }
  return { records, unreadable };
}

/**
 * Make the files match a proposal as the run now sees it: every chunk in the sent state has its
 * record on disk (replaced when the transaction was sent again), and every other chunk has none.
 * Called, and awaited, before each step of a run, so the record exists before the transaction does.
 */
export function syncSent(dir: string, p: Proposal): void {
  for (const c of p.chunks) {
    const r = sentRecordOf(p, c.index);
    if (r) {
      saveSent(dir, r);
    } else {
      removeSent(dir, { network: p.network, proposal: p.id, chunk: c.index });
    }
  }
}
