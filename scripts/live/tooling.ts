import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { digestCheckBinary } from "./repo.js";
import { Skip } from "./support.js";

/**
 * Tools some claims need that a judge's machine may not have: a pseudo-terminal (util-linux
 * `script`), a POSIX shell with `sed`, a network namespace (`unshare`), the Rust digest check. A
 * claim that needs one asks here; when it is missing the claim is a SKIP with one sentence, never
 * a FAIL and never a PASS. Each tool is probed once.
 */
const probed = new Map<string, string | undefined>();
let skipped = 0;

/** How many claims have been skipped because a tool is missing in this run. */
export const toolingSkips = (): number => skipped;

/** End the claim as a SKIP for a missing tool, and count it. */
export function skipForTooling(reason: string): never {
  skipped++;
  throw new Skip(reason);
}

function probe(name: string, reason: () => string | undefined): string | undefined {
  if (!probed.has(name)) probed.set(name, reason());
  return probed.get(name);
}

interface Probed {
  readonly status: number | null;
  readonly stdout: string;
}

/** util-linux prints its name in `script --version`; the BSD one on macOS and a missing one do not. */
export const terminalReason = (r: Probed): string | undefined =>
  r.status === 0 && /util-linux/.test(r.stdout)
    ? undefined
    : "a pseudo-terminal needs util-linux `script`, which is not here, so the typed prompts were not exercised";

/** `echo ab | sed 's/a/x/'` prints xb in any POSIX shell. */
export const shellReason = (r: Probed): string | undefined =>
  r.status === 0 && r.stdout.trim() === "xb"
    ? undefined
    : "a POSIX shell with sed is needed to corrupt the digest check's answer, and is not here";

export const terminalMissing = (): string | undefined =>
  probe("terminal", () => terminalReason(spawnSync("script", ["--version"], { encoding: "utf8" })));

export const shellMissing = (): string | undefined =>
  probe("shell", () =>
    shellReason(spawnSync("sh", ["-c", "echo ab | sed 's/a/x/'"], { encoding: "utf8" })),
  );

export const namespaceMissing = (): string | undefined =>
  probe("namespace", () =>
    spawnSync("unshare", ["-rn", "true"]).status === 0
      ? undefined
      : "no network namespace tool here (unshare), so signing without a network was not enforced",
  );

export const digestBuilt = (): boolean => existsSync(digestCheckBinary);

/** Skip the claim when the terminal tool is missing. */
export function requireTerminal(): void {
  const why = terminalMissing();
  if (why) skipForTooling(why);
}

/** Skip the claim when the shell tools are missing. */
export function requireShell(): void {
  const why = shellMissing();
  if (why) skipForTooling(why);
}
