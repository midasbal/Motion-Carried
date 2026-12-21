import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  decodedPayments,
  type IndependentCheck,
  type IndependentReport,
  isClassicChunk,
  isSmartChunk,
  networkByName,
  type Proposal,
  paymentsText,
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

/** The stamp a checker built from the source files that are here would report. */
export function currentSourceStamp(root: string = repositoryRoot): string | undefined {
  try {
    const dir = join(root, "contracts", "digest-check", "src");
    return createHash("sha256")
      .update(readFileSync(join(dir, "lib.rs")))
      .update(readFileSync(join(dir, "main.rs")))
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

const hexOf = (text: string): string => Buffer.from(text, "utf8").toString("hex");

export const entryRequest = (p: {
  passphrase: string;
  ruleIds: readonly number[];
  accountEntry: string;
}): string =>
  `entry ${hexOf(p.passphrase)} ${p.ruleIds.length === 0 ? "-" : p.ruleIds.join(",")} ${p.accountEntry}`;

export const digestRequest = (
  account: string,
  ruleIds: readonly number[],
  payloadHex: string,
): string => `digest ${account} ${ruleIds.length === 0 ? "-" : ruleIds.join(",")} ${payloadHex}`;

export const classicRequest = (passphrase: string, envelope: string): string =>
  `classic ${hexOf(passphrase)} ${envelope}`;

export const paidEntryRequest = (accountEntry: string): string => `paid-entry ${accountEntry}`;

export const paidClassicRequest = (envelope: string): string => `paid-classic ${envelope}`;

/** One line about two lists of payments: how many agree, or the first place they differ. */
function paidDetail(typescript: string, rust: string): string {
  if (typescript === rust) {
    const n = rust.split(";").length;
    return `${n} payment${n === 1 ? "" : "s"}, the same token, payee and amount in both decodes`;
  }
  const a = typescript.split(";");
  const b = rust.split(";");
  const at = a.findIndex((x, i) => x !== b[i]);
  const i = at === -1 ? a.length : at;
  const said = (x: string | undefined): string =>
    x === undefined || x === "-" ? "no payment" : x.split("|").join(" ");
  return `payment ${i + 1}: the TypeScript decode reads ${said(a[i])}, the Rust checker reads ${said(b[i])}`;
}

/** What the TypeScript decode says a chunk pays, or why it could not say. */
function typescriptPaid(signable: Proposal["chunks"][number]["signable"]): string {
  try {
    return paymentsText(decodedPayments(signable));
  } catch (e) {
    return `error: ${e instanceof Error ? e.message : String(e)}`;
  }
}

const NOT_RUN = (reason: string): IndependentReport => ({
  available: false,
  checks: [],
  failed: 0,
  reason,
});

const ruleCount = (n: string | undefined, want: number): boolean => Number(n) === want;

/** Recompute every chunk's payload, digest or transaction hash with the second implementation. */
export async function independentCheck(
  p: Proposal,
  bin: string | undefined,
  /** The stamp the checker must report; the repository's own source by default. */
  expectedStamp: string | undefined = currentSourceStamp(),
): Promise<IndependentReport> {
  if (!bin) return NOT_RUN("it is not built");
  const requests: string[] = ["version"];
  for (const c of p.chunks) {
    const s = c.signable;
    if (isSmartChunk(s)) {
      requests.push(
        entryRequest({
          passphrase: networkByName(s.network).passphrase,
          ruleIds: s.ruleIds,
          accountEntry: s.accountEntry,
        }),
        paidEntryRequest(s.accountEntry),
      );
    } else if (isClassicChunk(s)) {
      requests.push(classicRequest(s.networkPassphrase, s.txXdr), paidClassicRequest(s.txXdr));
    }
  }
  let answers: string[];
  try {
    answers = await askChecker(bin, requests);
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    // It could not even be started: nothing ran. Anything else is the checker failing on this proposal.
    if (/ENOENT|EACCES|ENOEXEC|spawn/.test(reason))
      return NOT_RUN(`it could not be started (${reason})`);
    return {
      available: true,
      checks: [{ chunk: 0, what: "recompute", ok: false, detail: `the checker failed: ${reason}` }],
      failed: 1,
    };
  }
  const stamp = answers[0] ?? "";
  if (!/^[0-9a-f]{64}$/.test(stamp)) {
    return NOT_RUN(
      "it was built from older source than this repository has (run `npm run digest:build`)",
    );
  }
  if (expectedStamp !== undefined && stamp !== expectedStamp) {
    return NOT_RUN(
      "it was built from other source than this repository has (run `npm run digest:build`)",
    );
  }
  const checks: IndependentCheck[] = [];
  const row = (
    chunk: number,
    what: string,
    recorded: string,
    recomputed: string | undefined,
  ): void => {
    const ok = recomputed === recorded;
    checks.push({
      chunk,
      what,
      ok,
      detail: ok
        ? `${recorded.length > 20 ? `${recorded.slice(0, 16)}...` : recorded} matches`
        : `recorded ${recorded}, recomputed ${recomputed}`,
    });
  };
  p.chunks.forEach((c, i) => {
    const s = c.signable;
    // Two requests a chunk, after the version line: the hashes, then what it pays.
    const answer = answers[2 * i + 1] ?? "";
    const rust = answers[2 * i + 2] ?? "";
    if (answer.startsWith("error")) {
      checks.push({
        chunk: i,
        what: "recompute",
        ok: false,
        detail: `the checker refused it: ${answer}`,
      });
    } else if (isSmartChunk(s)) {
      const [payload, digest, account, expiry, contexts] = answer.split(" ");
      row(i, "signature payload", s.payload, payload);
      row(i, "digest every signer approves", s.digest, digest);
      row(i, "account, read from the signed entry", s.account, account);
      row(i, "expiry ledger, read from the signed entry", String(s.expiryLedger), expiry);
      checks.push({
        chunk: i,
        what: "rule ids, one per authorization context",
        ok: ruleCount(contexts, s.ruleIds.length),
        detail: ruleCount(contexts, s.ruleIds.length)
          ? `${s.ruleIds.length} of ${s.ruleIds.length}`
          : `${s.ruleIds.length} rule ids for ${contexts} contexts`,
      });
    } else if (isClassicChunk(s)) {
      row(i, "transaction hash", s.txHash, answer);
    }
    const typescript = typescriptPaid(s);
    // Nothing is claimed about a chunk that pays nothing by either reading.
    if (typescript !== "-" || rust !== "-") {
      const ok = typescript === rust && !rust.startsWith("error");
      checks.push({
        chunk: i,
        what: "what is paid (token, payee, amount)",
        ok,
        detail: rust.startsWith("error")
          ? `the checker could not read it: ${rust}`
          : typescript.startsWith("error")
            ? `the TypeScript decode failed: ${typescript.slice(7)}`
            : paidDetail(typescript, rust),
      });
    }
  });
  return { available: true, checks, failed: checks.filter((c) => !c.ok).length };
}

/**
 * The gate in front of a signature. A check that ran and disagreed always stops the command. A
 * check that did not run (no checker, an out-of-date one) stops it only when the person asked for
 * the independent check to be required.
 */
export function refuseOnIndependent(r: IndependentReport, required: boolean): void {
  if (r.available && r.failed > 0) {
    throw new UsageError(
      `The independent check disagrees with this proposal (${r.failed} mismatch${r.failed === 1 ? "" : "es"}). Nothing was signed. Run carried verify on the proposal and do not sign it.`,
    );
  }
  if (!r.available && required) {
    throw new UsageError(
      `--require-independent: the independent check did not run${r.reason ? ` (${r.reason})` : ""}. Nothing was signed. Build it with: npm run digest:build`,
    );
  }
}
