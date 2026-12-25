import type { DecodedLine, Effect } from "./accounts/decode-support.js";
import { toHex, utf8 } from "./bytes.js";
import { networkByName } from "./network.js";
import { orderChangesOfEntry } from "./orders/changes.js";
import { isClassicChunk, isSmartChunk, type Proposal } from "./proposals/model.js";
import { decodedPayments, paymentsText, unreadablePayment } from "./proposals/payments.js";
import type { IndependentCheck, IndependentReport } from "./render/proposal.js";

/**
 * The comparison half of the independent check, shared by the command line (which asks a native
 * program) and the browser (which asks the same program compiled to WebAssembly). Nothing here
 * starts a process or loads a file: a caller supplies the answers, one line for each request line,
 * and this module says whether they agree with the proposal. Browser safe.
 */

/** How a checker is asked: one answer line for each request line, in order. */
export type AskChecker = (lines: readonly string[]) => Promise<string[]>;

const idsText = (ruleIds: readonly number[]): string =>
  ruleIds.length === 0 ? "-" : ruleIds.join(",");

const hexOf = (text: string): string => toHex(utf8(text));

export const entryRequest = (p: {
  passphrase: string;
  ruleIds: readonly number[];
  accountEntry: string;
}): string => `entry ${hexOf(p.passphrase)} ${idsText(p.ruleIds)} ${p.accountEntry}`;

export const digestRequest = (
  account: string,
  ruleIds: readonly number[],
  payloadHex: string,
): string => `digest ${account} ${idsText(ruleIds)} ${payloadHex}`;

export const classicRequest = (passphrase: string, envelope: string): string =>
  `classic ${hexOf(passphrase)} ${envelope}`;

export const paidEntryRequest = (accountEntry: string): string => `paid-entry ${accountEntry}`;

export const ordersEntryRequest = (accountEntry: string): string => `orders-entry ${accountEntry}`;

export const paidClassicRequest = (envelope: string): string => `paid-classic ${envelope}`;

/** The line that asks which source a checker was built from. */
export const VERSION_REQUEST = "version";

/**
 * The request lines for every chunk, in order: the hashes, then what the same bytes pay, and for a
 * smart chunk also the standing order rule changes it holds. See `requestsPerChunk`.
 */
export function independentRequests(p: Proposal): string[] {
  const requests: string[] = [];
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
        ordersEntryRequest(s.accountEntry),
      );
    } else if (isClassicChunk(s)) {
      requests.push(classicRequest(s.networkPassphrase, s.txXdr), paidClassicRequest(s.txXdr));
    }
  }
  return requests;
}

/** How many request lines a chunk has: three for a smart chunk, two for a classic one. */
export const requestsPerChunk = (s: Proposal["chunks"][number]["signable"]): number =>
  isSmartChunk(s) ? 3 : 2;

/** What the TypeScript decode reads as standing order rule changes in a chunk, or why it could not say. */
function typescriptOrders(accountEntry: string): string {
  try {
    return orderChangesOfEntry(accountEntry);
  } catch (e) {
    return `error: ${e instanceof Error ? e.message : String(e)}`;
  }
}

/** One line about two lists of payments: how many agree, or the first place they differ. */
export function paidDetail(typescript: string, rust: string): string {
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

const ruleCount = (n: string | undefined, want: number): boolean => Number(n) === want;

/** A report for a check that did not run: nothing was compared, and nothing is claimed. */
export const independentNotRun = (reason: string): IndependentReport => ({
  available: false,
  checks: [],
  failed: 0,
  reason,
});

/**
 * Compare the checker's answers with what the proposal records, row by row. `answers` are the
 * answers to `independentRequests(p)`, without the version line.
 */
export function compareIndependent(p: Proposal, answers: readonly string[]): IndependentReport {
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
  let at = 0;
  p.chunks.forEach((c, i) => {
    const s = c.signable;
    // The hashes, then what it pays, then (smart chunks) the order rule changes.
    const answer = answers[at] ?? "";
    const rust = answers[at + 1] ?? "";
    const rustOrders = answers[at + 2];
    at += requestsPerChunk(s);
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
    if (isSmartChunk(s)) {
      const ours = typescriptOrders(s.accountEntry);
      // Nothing is claimed about a chunk that holds no order change by either reading.
      if (ours !== "-" || (rustOrders ?? "-") !== "-") {
        const ok = ours === rustOrders && !ours.startsWith("error");
        checks.push({
          chunk: i,
          what: "standing order rule changes (payee, amount, period, payments, first due)",
          ok,
          detail: ok
            ? `${ours.split(";").length} change${ours.includes(";") ? "s" : ""}, the same terms in both decodes`
            : `the TypeScript decode reads ${ours}, the Rust checker reads ${rustOrders ?? "nothing"}`,
        });
      }
    }
    const typescript = typescriptPaid(s);
    // Nothing is claimed about a chunk that pays nothing by either reading.
    if (typescript !== "-" || rust !== "-") {
      const unreadable = typescript === rust ? unreadablePayment(rust) : undefined;
      const ok = typescript === rust && !rust.startsWith("error") && unreadable === undefined;
      checks.push({
        chunk: i,
        what: "what is paid (token, payee, amount)",
        ok,
        detail: rust.startsWith("error")
          ? `the checker could not read it: ${rust}`
          : typescript.startsWith("error")
            ? `the TypeScript decode failed: ${typescript.slice(7)}`
            : unreadable !== undefined
              ? `both decodes agree, and ${unreadable}: do not sign it`
              : paidDetail(typescript, rust),
      });
    }
  });
  return { available: true, checks, failed: checks.filter((c) => !c.ok).length };
}

/**
 * The sentence that stops a signature when the check ran and disagreed; nothing when it agreed or
 * did not run. The command line and the browser stop on this one sentence.
 */
export function independentDisagreement(r: IndependentReport): string | undefined {
  if (!r.available || r.failed === 0) return undefined;
  return `The independent check disagrees with this proposal (${r.failed} mismatch${r.failed === 1 ? "" : "es"}). Nothing was signed. Run carried verify on the proposal and do not sign it.`;
}

// ---------------------------------------------------------------- what the second implementation read

/** The words for one change a call makes to the treasury's rules. */
export function effectWords(e: Effect): string {
  switch (e.kind) {
    case "remove-rule":
      return `removal of rule ${e.ruleId}`;
    case "set-expiry":
      return `expiry of rule ${e.ruleId}`;
    case "remove-signer":
      return `removal of a signer from rule ${e.ruleId}`;
    case "add-signer":
      return `a signer added to rule ${e.ruleId}`;
    case "remove-policy":
      return `removal of a policy from rule ${e.ruleId}`;
    case "add-policy":
      return `a policy added to rule ${e.ruleId}`;
    case "set-threshold":
      return `threshold of rule ${e.ruleId}`;
    case "set-limit":
      return `spending limit of rule ${e.ruleId}`;
    case "add-rule":
      return "a new rule";
  }
}

/** What each chunk's decode says besides payments: the changes to the rules and any call that can move any amount. */
export interface ChunkDecode {
  readonly lines: readonly Pick<DecodedLine, "kind" | "text">[];
  readonly effects?: readonly Effect[];
}

const CHECKED_BY_CHECKER = new Set(["power"]);

/**
 * One line for each chunk saying what the second implementation recomputed and compared, from the
 * rows it returned (never from the kind of proposal), and what it did not read: the changes to the
 * treasury's rules and any other call, which the TypeScript decode alone reads and which are gated
 * by the typed id. A check that did not run says that nothing was recomputed.
 */
export function independentCoverage(
  p: Proposal,
  report: IndependentReport,
  decodes: readonly ChunkDecode[],
): string[] {
  const many = p.chunks.length > 1;
  return p.chunks.map((chunk, i) => {
    const at = many ? `Chunk ${i + 1}: ` : "";
    if (chunk.state === "executed")
      return `${at}already executed: not read again by the second implementation.`;
    if (!report.available) {
      return `${at}the second implementation did not run: nothing in this chunk was recomputed by it.`;
    }
    const rows = report.checks.filter((c) => c.chunk === i);
    const bad = rows.filter((c) => !c.ok).map((c) => c.what);
    const good = [...new Set(rows.filter((c) => c.ok).map((c) => c.what))];
    const read =
      bad.length > 0
        ? `it DISAGREES on ${bad.join(", ")}`
        : good.length === 0
          ? "it compared nothing"
          : `it recomputed and compared ${good.join(", ")}`;
    const d = decodes[i];
    const changes = (d?.effects ?? []).map(effectWords);
    const powers = (d?.lines ?? []).filter((l) => CHECKED_BY_CHECKER.has(l.kind)).length;
    const unread: string[] = [];
    if (changes.length > 0) {
      unread.push(
        `governance change: ${changes.join("; ")}, decoded by one implementation only, gated by the typed change id`,
      );
    }
    if (powers > 0) {
      unread.push(
        `${powers === 1 ? "a call" : `${powers} calls`} that can move any amount or replace code, decoded by one implementation only, gated by the typed id`,
      );
    }
    const tail =
      unread.length > 0
        ? `it did not read: ${unread.join("; ")}`
        : "it did not read the sentences above or how an amount reads in a token's decimals; no governance change was found in this chunk";
    return `${at}${read}; ${tail}.`;
  });
}
