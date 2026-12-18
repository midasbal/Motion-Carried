/**
 * One claims registry and one reporter for every live check.
 *
 * A claim is a plain sentence about what the product does, the check that proves it by running,
 * and the evidence the check prints: transaction hashes (shown as explorer links), a ledger, a
 * proposal id. The live scripts register their claims here as they run (see support.ts), each
 * script can still be run on its own, and `npm run demo` runs them all and prints the one table
 * below, with an exit status that is 0 only when every claim passed.
 */
export const EXPLORER = "https://stellar.expert/explorer/testnet/tx/";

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
  readonly ok: boolean;
  readonly evidence: Evidence;
  readonly ms: number;
}

const results: ClaimResult[] = [];
const counters = new Map<string, number>();
let currentSet = "";

export const claimResults = (): readonly ClaimResult[] => results;

export function beginSet(name: string): void {
  currentSet = name;
}

export const activeSet = (): string => currentSet;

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

export function record(
  set: string,
  sentence: string,
  ok: boolean,
  detail: string | Evidence,
  ms: number,
): ClaimResult {
  const n = (counters.get(set) ?? 0) + 1;
  counters.set(set, n);
  const result: ClaimResult = {
    id: `${set}.${String(n).padStart(2, "0")}`,
    set,
    sentence,
    ok,
    evidence: typeof detail === "string" ? evidenceOf(detail) : detail,
    ms,
  };
  results.push(result);
  return result;
}

const clip = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n - 3)}...`);

/** The one PASS or FAIL table. Returns the exit status: 0 when every claim passed. */
export function report(
  all: readonly ClaimResult[],
  opts: { title: string; slow?: number },
): number {
  const failed = all.filter((r) => !r.ok);
  const lines: string[] = ["", `${opts.title}`, "=".repeat(Math.max(opts.title.length, 20))];
  for (const r of all) {
    const e = r.evidence;
    lines.push(`${r.ok ? "PASS" : "FAIL"}  ${r.id.padEnd(14)} ${r.sentence}`);
    const extra = [
      e.ledger ? `ledger ${e.ledger}` : "",
      e.proposal ? `proposal ${e.proposal.slice(0, 12)}` : "",
    ].filter(Boolean);
    const note = clip(e.note, 200);
    if (note || extra.length > 0)
      lines.push(`      evidence: ${[note, ...extra].filter(Boolean).join("; ")}`);
    for (const tx of e.txs) lines.push(`      tx ${EXPLORER}${tx}`);
  }
  const total = all.reduce((s, r) => s + r.ms, 0);
  lines.push(
    "",
    `${all.length - failed.length} of ${all.length} claims passed${failed.length ? `, ${failed.length} FAILED` : ""} (${(total / 1000).toFixed(0)} s of checks)`,
  );
  if (failed.length > 0) {
    lines.push(
      "Failed:",
      ...failed.map((r) => `  ${r.id} ${r.sentence}: ${clip(r.evidence.note, 160)}`),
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
  return failed.length === 0 ? 0 : 1;
}
