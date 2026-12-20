import { spawnSync } from "node:child_process";
import { contractsDir } from "./repo.js";
import { digestBuilt } from "./tooling.js";

/**
 * The independent digest check is a small Rust program the product runs next to its own
 * implementation. It is built here the first time, when Rust is installed and the person has not
 * said otherwise, and the run says so before it starts: a release build can take minutes.
 */
export interface DigestState {
  readonly built: boolean;
  /** Why it is not built, in words that finish "so that check is reported as SKIP". */
  readonly reason?: string;
  /** How long the build took, when this run built it. */
  readonly seconds?: number;
}

/** What the build needs from the machine; a unit test replaces it. */
export interface BuildTools {
  built(): boolean;
  hasCargo(): boolean;
  build(): number | null;
  say(line: string): void;
  now(): number;
}

export const realTools: BuildTools = {
  built: digestBuilt,
  hasCargo: () => spawnSync("cargo", ["--version"], { encoding: "utf8" }).status === 0,
  build: () =>
    spawnSync("cargo", ["build", "--release", "--locked", "-p", "motion-carried-digest-check"], {
      cwd: contractsDir,
      stdio: "inherit",
    }).status,
  say: (line) => console.log(line),
  now: Date.now,
};

export function ensureDigestCheck(enabled: boolean, tools: BuildTools = realTools): DigestState {
  if (tools.built()) return { built: true };
  if (!enabled) {
    tools.say("Not building the independent digest check (--no-digest-build).");
    return { built: false, reason: "it was not built (--no-digest-build)" };
  }
  if (!tools.hasCargo()) {
    tools.say("No Rust toolchain: the independent digest check is not built, and verify says so.");
    return { built: false, reason: "no Rust toolchain here" };
  }
  tools.say(
    "Building the independent digest check, first time only. This can take a few minutes; skip it with --no-digest-build.",
  );
  const started = tools.now();
  const status = tools.build();
  const seconds = Math.round((tools.now() - started) / 1000);
  if (status !== 0 || !tools.built()) {
    tools.say(`The build failed, so the independent digest check is reported as SKIP.`);
    return { built: false, reason: "its build failed", seconds };
  }
  tools.say(`Built the independent digest check in ${seconds} s.`);
  return { built: true, seconds };
}
