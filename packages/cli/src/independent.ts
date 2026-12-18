import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isClassicChunk, isSmartChunk, networkByName, type Proposal } from "@motion-carried/core";

/**
 * The second implementation. contracts/digest-check is a small Rust program that recomputes, from
 * the official XDR types, the two hashes a signer's approval stands on: the signature payload of
 * a smart-account authorization entry (and from it the digest the account's signers approve), and
 * the transaction hash of a classic proposal. This module feeds it a proposal's raw material and
 * compares what it says with what the proposal records.
 *
 * Independent of the TypeScript code: the XDR encoding, the hash preimage structures, the network
 * id, the digest struct. Not independent of it: the inputs (the entry and the call tree are read
 * from the same proposal), and everything about reading a transfer as a sentence, which is the
 * TypeScript decode alone.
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

/** Ask the checker: one request line in, one answer line out. */
export function askChecker(bin: string, lines: readonly string[]): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, [], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      err += d.toString();
    });
    child.once("error", reject);
    child.once("close", (code) => {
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
  account: string;
  ruleIds: readonly number[];
  expiryLedger: number;
  accountEntry: string;
}): string =>
  `entry ${hexOf(p.passphrase)} ${p.account} ${p.ruleIds.length === 0 ? "-" : p.ruleIds.join(",")} ${p.expiryLedger} ${p.accountEntry}`;

export const digestRequest = (
  account: string,
  ruleIds: readonly number[],
  payloadHex: string,
): string => `digest ${account} ${ruleIds.length === 0 ? "-" : ruleIds.join(",")} ${payloadHex}`;

export const classicRequest = (passphrase: string, envelope: string): string =>
  `classic ${hexOf(passphrase)} ${envelope}`;

export interface IndependentCheck {
  readonly chunk: number;
  readonly what: string;
  readonly ok: boolean;
  /** One line a person can read. */
  readonly detail: string;
}

export interface IndependentReport {
  readonly available: boolean;
  readonly checks: readonly IndependentCheck[];
  readonly failed: number;
}

/** Recompute every chunk's payload, digest or transaction hash with the second implementation. */
export async function independentCheck(
  p: Proposal,
  bin: string | undefined,
): Promise<IndependentReport> {
  if (!bin) return { available: false, checks: [], failed: 0 };
  const requests: string[] = [];
  for (const c of p.chunks) {
    const s = c.signable;
    if (isSmartChunk(s)) {
      requests.push(
        entryRequest({
          passphrase: networkByName(s.network).passphrase,
          account: s.account,
          ruleIds: s.ruleIds,
          expiryLedger: s.expiryLedger,
          accountEntry: s.accountEntry,
        }),
      );
    } else if (isClassicChunk(s)) {
      requests.push(classicRequest(s.networkPassphrase, s.txXdr));
    }
  }
  const answers = await askChecker(bin, requests);
  const checks: IndependentCheck[] = [];
  p.chunks.forEach((c, i) => {
    const s = c.signable;
    const answer = answers[i] ?? "";
    if (answer.startsWith("error")) {
      checks.push({
        chunk: i,
        what: "recompute",
        ok: false,
        detail: `the checker refused it: ${answer}`,
      });
    } else if (isSmartChunk(s)) {
      const [payload, digest] = answer.split(" ");
      checks.push({
        chunk: i,
        what: "signature payload",
        ok: payload === s.payload,
        detail:
          payload === s.payload
            ? `${s.payload.slice(0, 16)}... matches`
            : `recorded ${s.payload}, recomputed ${payload}`,
      });
      checks.push({
        chunk: i,
        what: "digest every signer approves",
        ok: digest === s.digest,
        detail:
          digest === s.digest
            ? `${s.digest.slice(0, 16)}... matches`
            : `recorded ${s.digest}, recomputed ${digest}`,
      });
    } else if (isClassicChunk(s)) {
      checks.push({
        chunk: i,
        what: "transaction hash",
        ok: answer === s.txHash,
        detail:
          answer === s.txHash
            ? `${s.txHash.slice(0, 16)}... matches`
            : `recorded ${s.txHash}, recomputed ${answer}`,
      });
    }
  });
  return { available: true, checks, failed: checks.filter((c) => !c.ok).length };
}
