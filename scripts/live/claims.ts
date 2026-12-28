/**
 * One claims registry and one reporter for every live check.
 *
 * A claim is a plain sentence about what the product does, the check that proves it by running,
 * and the evidence the check prints: transaction hashes (shown as explorer links), a ledger, a
 * proposal id. The live scripts register their claims here as they run (see support.ts), each
 * script can still be run on its own, and `npm run demo` runs them all and prints the one table
 * below, with an exit status that is 0 only when no claim failed and no setup step broke.
 *
 * Every claim ends in one of four states:
 *   PASS      the check asserted something about the outcome and it held;
 *   FAIL      the check asserted something and it did not hold, or it could not run;
 *   OBSERVED  an experiment that records what the network did and asserts nothing about it;
 *   SKIP      a tool or condition the check needs was missing (the reason is printed).
 * FAIL changes the exit status. So does a SKIP that is `blocked`: a claim that could not run because
 * a claim or setup step it needs did not pass, which is never a quiet pass. Setup steps (fund an account, deploy a contract) are not
 * claims: they print as `setup` lines, are listed apart, and a broken one fails the run.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export const EXPLORER = "https://stellar.expert/explorer/testnet/tx/";

export type Status = "PASS" | "FAIL" | "OBSERVED" | "SKIP";

export interface Evidence {
  /** What the check saw, in a sentence or two. */
  readonly note: string;
  /** Transaction hashes the claim rests on. */
  readonly txs: readonly string[];
  readonly ledger?: number;
  /** Proposal id (or its short form), when the claim is about one. */
  readonly proposal?: string;
}

export interface ClaimResult {
  /** `<set>.<number>`: the set is the script, the number its order in the script. */
  readonly id: string;
  readonly set: string;
  readonly sentence: string;
  readonly status: Status;
  readonly evidence: Evidence;
  readonly ms: number;
  /** A SKIP because a claim or setup step this one needs did not pass; such a run does not exit 0. */
  readonly blocked?: boolean;
}

export interface SetupResult {
  /** `<set>.<number>`: a setup step takes a number in the order too. */
  readonly id: string;
  readonly set: string;
  readonly title: string;
  readonly ok: boolean;
  readonly note: string;
}

const results: ClaimResult[] = [];
const setups: SetupResult[] = [];
const counters = new Map<string, number>();
let currentSet = "";

export const claimResults = (): readonly ClaimResult[] => results;
export const setupResults = (): readonly SetupResult[] => setups;

export function beginSet(name: string): void {
  currentSet = name;
}

export const activeSet = (): string => currentSet;

/**
 * The claim whose check is running, kept with the work it starts (two lanes of the story run at
 * the same time), so a command that takes long can say which claim it belongs to.
 */
const running = new AsyncLocalStorage<string>();

/** Run a check with its claim named for everything it starts. */
export const inClaim = <T>(claim: string, work: () => Promise<T>): Promise<T> =>
  running.run(claim, work);

/** The claim the calling code is running for, or undefined outside a claim. */
export const runningClaim = (): string | undefined => running.getStore();

/** Evidence from a free-text result: explorer links become transaction hashes, "ledger N" a ledger. */
export function evidenceOf(text: string): Evidence {
  const txs = [...text.matchAll(/stellar\.expert\/explorer\/testnet\/tx\/([0-9a-f]{64})/g)].map(
    (m) => m[1] as string,
  );
  const ledger = /ledger (\d+)/.exec(text)?.[1];
  const proposal = /proposal ([0-9a-f]{8,64})/.exec(text)?.[1];
  return {
    note: text
      .replace(/https:\/\/stellar\.expert\/explorer\/testnet\/tx\/[0-9a-f]{64}/g, "")
      .replace(/\s{2,}/g, " ")
      .trim(),
    txs: [...new Set(txs)],
    ...(ledger ? { ledger: Number(ledger) } : {}),
    ...(proposal ? { proposal } : {}),
  };
}

/** The next id of a set. Setup steps take a number too, so a claim keeps its id when a step before it stops being a claim. */
function nextId(set: string): string {
  const n = (counters.get(set) ?? 0) + 1;
  counters.set(set, n);
  return `${set}.${String(n).padStart(2, "0")}`;
}

/** Burn the next id of the active set: a claim that was removed keeps its number, so no later claim takes it. */
export function retireId(): void {
  nextId(currentSet);
}

export function record(
  set: string,
  sentence: string,
  status: Status,
  detail: string | Evidence,
  ms: number,
  blocked = false,
): ClaimResult {
  const result: ClaimResult = {
    id: nextId(set),
    set,
    sentence,
    status,
    evidence: typeof detail === "string" ? evidenceOf(detail) : detail,
    ms,
    ...(blocked ? { blocked: true } : {}),
  };
  results.push(result);
  return result;
}

export function recordSetup(set: string, title: string, ok: boolean, note: string): SetupResult {
  const result: SetupResult = { id: nextId(set), set, title, ok, note };
  setups.push(result);
  return result;
}

const clip = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n - 3)}...`);

export interface Counts {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly observed: number;
  readonly skipped: number;
  /** Of the skipped, those that could not run because a claim or setup step they need did not pass. */
  readonly blocked: number;
}

export function countStatuses(all: readonly ClaimResult[]): Counts {
  const n = (s: Status): number => all.filter((r) => r.status === s).length;
  return {
    total: all.length,
    passed: n("PASS"),
    failed: n("FAIL"),
    observed: n("OBSERVED"),
    skipped: n("SKIP"),
    blocked: all.filter((r) => r.blocked === true).length,
  };
}

/** The one summary line, each status counted apart. */
export function summaryLine(c: Counts, setupFailures = 0): string {
  const why =
    c.blocked > 0 ? ` (${c.blocked} of them because a claim or step they need did not pass)` : "";
  return `${c.total} claims: ${c.passed} passed, ${c.failed} failed, ${c.observed} observed, ${c.skipped} skipped${why}${setupFailures ? `; ${setupFailures} setup steps FAILED` : ""}`;
}

/**
 * The exit status: 0 only when no claim failed, no setup step broke and no claim was left unrun
 * because one it needs did not pass. A SKIP for a missing tool and OBSERVED never fail a run.
 */
export const exitCode = (c: Counts, setupFailures = 0): number =>
  c.failed === 0 && setupFailures === 0 && c.blocked === 0 ? 0 : 1;

/** The one table. Returns the exit status: 0 when nothing failed. */
export function report(
  all: readonly ClaimResult[],
  opts: {
    title: string;
    slow?: number;
    setups?: readonly SetupResult[];
    /** Lines printed under the title, before the table (the story run states its time, faucet calls and requirements here). */
    header?: readonly string[];
  },
): number {
  const counts = countStatuses(all);
  const badSetups = (opts.setups ?? []).filter((s) => !s.ok);
  const lines: string[] = ["", `${opts.title}`, "=".repeat(Math.max(opts.title.length, 20))];
  if (opts.header && opts.header.length > 0) lines.push(...opts.header, "");
  for (const r of all) {
    const e = r.evidence;
    lines.push(`${r.status.padEnd(8)}  ${r.id.padEnd(14)} ${r.sentence}`);
    const extra = [
      e.ledger ? `ledger ${e.ledger}` : "",
      e.proposal ? `proposal ${e.proposal.slice(0, 12)}` : "",
    ].filter(Boolean);
    const note = clip(e.note, 200);
    const label = r.blocked ? "skipped" : r.status === "SKIP" ? "skipped because" : "evidence";
    if (note || extra.length > 0)
      lines.push(`          ${label}: ${[note, ...extra].filter(Boolean).join("; ")}`);
    for (const tx of e.txs) lines.push(`          tx ${EXPLORER}${tx}`);
  }
  const total = all.reduce((s, r) => s + r.ms, 0);
  const setupCount = opts.setups?.length ?? 0;
  lines.push(
    "",
    `${summaryLine(counts, badSetups.length)} (${(total / 1000).toFixed(0)} s of checks${setupCount ? `, ${setupCount} setup step${setupCount === 1 ? "" : "s"} not counted as claims` : ""})`,
  );
  if (counts.failed > 0 || badSetups.length > 0) {
    lines.push(
      "Failed:",
      ...badSetups.map((s) => `  setup ${s.title}: ${clip(s.note, 160)}`),
      ...all
        .filter((r) => r.status === "FAIL")
        .map((r) => `  ${r.id} ${r.sentence}: ${clip(r.evidence.note, 160)}`),
    );
  }
  const skipped = all.filter((r) => r.status === "SKIP");
  if (skipped.length > 0) {
    lines.push(
      "Skipped (not run, not passed):",
      ...skipped.map((r) => `  ${r.id} ${clip(r.sentence, 80)}: ${clip(r.evidence.note, 100)}`),
    );
  }
  const slow = [...all].sort((a, b) => b.ms - a.ms).slice(0, opts.slow ?? 0);
  if (slow.length > 0) {
    lines.push(
      "Slowest claims:",
      ...slow.map(
        (r) => `  ${(r.ms / 1000).toFixed(0).padStart(4)} s  ${r.id} ${clip(r.sentence, 90)}`,
      ),
    );
  }
  console.log(lines.join("\n"));
  return exitCode(counts, badSetups.length);
}
