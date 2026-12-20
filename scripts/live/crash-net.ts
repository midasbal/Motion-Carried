import { describeError } from "./checks.js";
import { activeSet, record } from "./claims.js";
import { EXIT } from "./demo-args.js";
import { removeAllScratch } from "./scratch.js";

/**
 * A stray rejection or exception must not lose the table of a run that may have taken an hour. It
 * is recorded as a failure of the set that was running, the table of everything that exists is
 * printed by `printTable`, and the run ends with a failing status whatever the table says.
 */
export function installCrashNet(printTable: () => number): void {
  let ending = false;
  const crashed = (e: unknown): void => {
    if (ending) return;
    ending = true;
    const set = activeSet() || "demo";
    record(set, `the ${set} run ended with an error nobody handled`, "FAIL", describeError(e), 0);
    console.error(`\nThe run stopped on an unhandled error: ${describeError(e)}`);
    const code = printTable();
    removeAllScratch();
    process.exit(code === EXIT.ok ? EXIT.failed : code);
  };
  process.on("unhandledRejection", crashed);
  process.on("uncaughtException", crashed);
}
