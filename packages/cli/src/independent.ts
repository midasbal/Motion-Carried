import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  compareIndependent,
  type IndependentReport,
  independentDisagreement,
  independentNotRead,
  independentNotRun,
  independentRequests,
  type Proposal,
  VERSION_REQUEST,
} from "@motion-carried/core";
import { UsageError } from "./args.js";

/**
 * The second implementation. contracts/digest-check is a small Rust program that recomputes, from
 * the official XDR types, the two hashes a signer's approval stands on: the signature payload of
 * a smart-account authorization entry (and from it the digest the account's signers approve), and
 * the transaction hash of a classic proposal. It also reads what the same signed bytes pay. This
 * module feeds it a proposal's raw material and compares what it says with what the proposal
 * records, and its list of payments with the TypeScript decode's.
 *
 * Independent of the TypeScript code: the XDR encoding, the hash preimage structures, the network
 * id, the digest struct, and for an authorization entry also the account, the expiry ledger and
 * the number of authorization contexts, which the checker reads out of the signed entry itself and
 * this module only compares. Not independent of it: the entry and the call tree (read from the
 * same proposal), the rule ids (the signers choose them; they are not in an unsigned entry), the
 * sentences a person reads, and any call that is not a transfer or a payment.
 *
 * A checker built from older source than the files in this repository is refused as stale (it
 * reports a stamp, the hash of its source files, which is compared with the files as they are).
 */

const here = dirname(fileURLToPath(import.meta.url));
/** packages/cli/dist or src to the repository root. */
export const repositoryRoot = join(here, "..", "..", "..");

// The request lines are built in core, where the browser builds the same ones.
export {
  classicRequest,
  digestRequest,
  entryRequest,
  paidClassicRequest,
  paidEntryRequest,
} from "@motion-carried/core";

export function digestBinaryPath(explicit?: string): string | undefined {
  // A path given on purpose is the only one tried: it must not quietly fall back to another binary.
  const candidates = explicit
    ? [explicit]
    : [join(repositoryRoot, "contracts", "target", "release", "digest-check")];
  for (const c of candidates) {
    try {
      accessSync(c, constants.X_OK);
      return c;
    } catch {
      // try the next
    }
  }
  return undefined;
}

/** The stamp a checker built from the source files that are here would report: the hash of lib.rs, gov.rs, main.rs and wasm.rs, in that order. */
export function currentSourceStamp(root: string = repositoryRoot): string | undefined {
  try {
    const dir = join(root, "contracts", "digest-check", "src");
    return createHash("sha256")
      .update(readFileSync(join(dir, "lib.rs")))
      .update(readFileSync(join(dir, "gov.rs")))
      .update(readFileSync(join(dir, "main.rs")))
      .update(readFileSync(join(dir, "wasm.rs")))
      .digest("hex");
  } catch {
    return undefined;
  }
}

/** The longest the checker may take. A hung binary becomes a failed check, never a command that waits for ever. */
const CHECKER_SECONDS = 30;

/** Ask the checker: one request line in, one answer line out. */
export function askChecker(
  bin: string,
  lines: readonly string[],
  seconds = CHECKER_SECONDS,
): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, [], {
      stdio: ["pipe", "pipe", "pipe"],
      timeout: seconds * 1000,
      killSignal: "SIGKILL",
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      err += d.toString();
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (signal !== null) {
        return reject(new Error(`the digest checker did not answer within ${seconds} seconds`));
      }
      if (code !== 0)
        return reject(new Error(`the digest checker exited with ${code}: ${err.trim()}`));
      const answers = out.split("\n").filter((l) => l !== "");
      if (answers.length !== lines.length) {
        return reject(
          new Error(`the digest checker answered ${answers.length} of ${lines.length} requests`),
        );
      }
      resolve(answers);
    });
    child.stdin.end(`${lines.join("\n")}\n`);
  });
}

/** Recompute every chunk's payload, digest or transaction hash with the second implementation. */
export async function independentCheck(
  p: Proposal,
  bin: string | undefined,
  /** The stamp the checker must report; the repository's own source by default. */
  expectedStamp: string | undefined = currentSourceStamp(),
): Promise<IndependentReport> {
  if (!bin) return independentNotRun("it is not built");
  let answers: string[];
  try {
    answers = await askChecker(bin, [VERSION_REQUEST, ...independentRequests(p)]);
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    // It could not even be started: nothing ran. Anything else is the checker failing on this proposal.
    if (/ENOENT|EACCES|ENOEXEC|spawn/.test(reason))
      return independentNotRun(`it could not be started (${reason})`);
    return {
      available: true,
      checks: [{ chunk: 0, what: "recompute", ok: false, detail: `the checker failed: ${reason}` }],
      failed: 1,
    };
  }
  const stamp = answers[0] ?? "";
  if (!/^[0-9a-f]{64}$/.test(stamp)) {
    return independentNotRun(
      "it was built from older source than this repository has (run `npm run digest:build`)",
    );
  }
  if (expectedStamp !== undefined && stamp !== expectedStamp) {
    return independentNotRun(
      "it was built from other source than this repository has (run `npm run digest:build`)",
    );
  }
  return compareIndependent(p, answers.slice(1));
}

/**
 * The gate in front of a signature. A check that ran and disagreed always stops the command. A
 * check that did not run (no checker, an out-of-date one), or ran and did not read part of the
 * proposal, stops it only when the person asked for the independent check to be required.
 */
export function refuseOnIndependent(r: IndependentReport, required: boolean): void {
  const disagrees = independentDisagreement(r);
  if (disagrees !== undefined) throw new UsageError(disagrees);
  if (!r.available && required) {
    throw new UsageError(
      `--require-independent: the independent check did not run${r.reason ? ` (${r.reason})` : ""}. Nothing was signed. Build it with: npm run digest:build`,
    );
  }
  const unread = independentNotRead(r);
  if (unread !== undefined && required) {
    throw new UsageError(`--require-independent: ${unread} Nothing was signed.`);
  }
}
