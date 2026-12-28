import type { DecodedLine } from "./accounts/decode.js";
import { toHex, utf8 } from "./bytes.js";
import { governanceOfLines } from "./govern/lines.js";
import { networkByName } from "./network.js";
import { ordersOfLines } from "./orders/changes.js";
import { decodedLinesOf } from "./proposals/decoded.js";
import { isClassicChunk, isSmartChunk, type Proposal } from "./proposals/model.js";
import { paymentsOfLines, paymentsText, unreadablePayment } from "./proposals/payments.js";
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

export const governanceEntryRequest = (accountEntry: string): string =>
  `governance-entry ${accountEntry}`;

export const governanceClassicRequest = (envelope: string): string =>
  `governance-classic ${envelope}`;

/** The line that asks which source a checker was built from. */
export const VERSION_REQUEST = "version";

/**
 * The request lines for every chunk, in order: the hashes, then what the same bytes pay, for a
 * smart chunk the standing order rule changes it holds, and last every change the bytes make to the
 * treasury itself. See `requestsPerChunk`.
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
        governanceEntryRequest(s.accountEntry),
      );
    } else if (isClassicChunk(s)) {
      requests.push(
        classicRequest(s.networkPassphrase, s.txXdr),
        paidClassicRequest(s.txXdr),
        governanceClassicRequest(s.txXdr),
      );
    }
  }
  return requests;
}

/** How many request lines a chunk has: four for a smart chunk, three for a classic one. */
export const requestsPerChunk = (s: Proposal["chunks"][number]["signable"]): number =>
  isSmartChunk(s) ? 4 : 3;

/** The decode of a chunk that the TypeScript side of every comparison is taken from. */
export type ChunkDecoder = (
  signable: Proposal["chunks"][number]["signable"],
) => readonly DecodedLine[];

/** What the TypeScript decode says, from the lines a person reads, or why it could not say. */
function fromDecode(
  lines: readonly DecodedLine[] | Error,
  read: (l: readonly DecodedLine[]) => string,
): string {
  if (lines instanceof Error) return `error: ${lines.message}`;
  try {
    return read(lines);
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

const NOT_READ = "notread";

/** An item in words: `add-signer`, or for one not read the call that was not. */
function itemWords(item: string): string {
  const f = item.split("|");
  if (f[0] === NOT_READ) {
    return f[1] === "op"
      ? `the ${f[2]} operation`
      : f[1] === "host"
        ? "a contract creation"
        : `${f[2]} on ${f[1]}`;
  }
  return f[0] ?? "";
}

/** The three ways two readings of a chunk's changes to the treasury can stand. */
export interface GovernanceVerdict {
  /** Every item is read, and the same in both. */
  readonly ok: boolean;
  /** Not a disagreement: the checker did not read at least one item that the decode did. */
  readonly unread: boolean;
  readonly detail: string;
}

/**
 * Compare the two readings of one chunk, item by item and in order. Equal items agree. An item the
 * checker reports as not read is never an agreement, and is not a disagreement either: it is a
 * part of the chunk nothing recomputed. Any other difference, in number or in an item, is a
 * disagreement, and so is an item the checker read where the TypeScript decode did not.
 */
export function compareGovernance(typescript: string, rust: string): GovernanceVerdict {
  if (rust.startsWith("error")) {
    return { ok: false, unread: false, detail: `the checker could not read it: ${rust}` };
  }
  if (typescript.startsWith("error")) {
    return {
      ok: false,
      unread: false,
      detail: `the TypeScript decode failed: ${typescript.slice(7)}`,
    };
  }
  if (typescript === "-" && rust === "-") {
    return {
      ok: true,
      unread: false,
      detail: "no call or operation besides payments, in both decodes",
    };
  }
  const a = typescript === "-" ? [] : typescript.split(";");
  const b = rust === "-" ? [] : rust.split(";");
  const said = (x: string | undefined): string =>
    x === undefined ? "nothing" : x.split("|").join(" ");
  if (a.length !== b.length) {
    return {
      ok: false,
      unread: false,
      detail: `the TypeScript decode reads ${a.length} change${a.length === 1 ? "" : "s"}, the Rust checker reads ${b.length}`,
    };
  }
  const notRead: string[] = [];
  for (let i = 0; i < a.length; i += 1) {
    const ours = a[i] as string;
    const theirs = b[i] as string;
    const theirsUnread = theirs.startsWith(NOT_READ);
    if (ours === theirs && !theirsUnread) continue;
    if (theirsUnread && !ours.startsWith(NOT_READ)) {
      notRead.push(itemWords(theirs));
      continue;
    }
    if (ours === theirs) {
      notRead.push(itemWords(theirs));
      continue;
    }
    return {
      ok: false,
      unread: false,
      detail: `change ${i + 1}: the TypeScript decode reads ${said(ours)}, the Rust checker reads ${said(theirs)}`,
    };
  }
  if (notRead.length > 0) {
    return {
      ok: false,
      unread: true,
      detail: `not read by the checker: ${notRead.join(", ")}`,
    };
  }
  return {
    ok: true,
    unread: false,
    detail: `${a.length} change${a.length === 1 ? "" : "s"} read the same in both decodes: ${[...new Set(a.map(itemWords))].join(", ")}`,
  };
}

/** The row a chunk gets when the decode a person reads of it could not be made. */
export const DECODE_ROW = "the decode a person reads";

/** The row every chunk gets for what its bytes do to the treasury itself. */
export const GOVERNANCE_ROW =
  "changes to the treasury (signers, rules, thresholds, limits, orders)";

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
 *
 * What is paid, what standing orders change and what changes about the treasury are compared with
 * the decode a person reads of the chunk (`decode`, by default the function the page and the
 * command line render their sentences from): the structured data of its lines, never a second
 * reading of the bytes. The hashes are compared with what the proposal records.
 */
export function compareIndependent(
  p: Proposal,
  answers: readonly string[],
  decode: ChunkDecoder = decodedLinesOf,
): IndependentReport {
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
    // The hashes, then what it pays, then (smart chunks) the order rule changes, then the changes
    // to the treasury itself.
    const answer = answers[at] ?? "";
    const rust = answers[at + 1] ?? "";
    const rustOrders = isSmartChunk(s) ? answers[at + 2] : undefined;
    const rustGovernance = answers[at + (isSmartChunk(s) ? 3 : 2)];
    at += requestsPerChunk(s);
    let decoded: readonly DecodedLine[] | Error;
    try {
      decoded = decode(s);
    } catch (e) {
      decoded = e instanceof Error ? e : new Error(String(e));
    }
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
    if (decoded instanceof Error) {
      // Nothing can be compared with a decode that did not come out: one row, and the check stops.
      checks.push({
        chunk: i,
        what: DECODE_ROW,
        ok: false,
        detail: `the TypeScript decode failed: ${decoded.message}`,
      });
      return;
    }
    if (isSmartChunk(s)) {
      const ours = fromDecode(decoded, ordersOfLines);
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
    if (!answer.startsWith("error")) {
      if (rustGovernance === undefined) {
        checks.push({
          chunk: i,
          what: GOVERNANCE_ROW,
          ok: false,
          unread: true,
          detail: "the checker returned no reading of the changes in this chunk",
        });
      } else {
        const v = compareGovernance(fromDecode(decoded, governanceOfLines), rustGovernance);
        checks.push({
          chunk: i,
          what: GOVERNANCE_ROW,
          ok: v.ok,
          ...(v.unread ? { unread: true } : {}),
          detail: v.detail,
        });
      }
    }
    const typescript = fromDecode(decoded, (l) => paymentsText(paymentsOfLines(l)));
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
  const unread = checks.filter((c) => c.unread).length;
  return {
    available: true,
    checks,
    failed: checks.filter((c) => !c.ok && !c.unread).length,
    ...(unread > 0 ? { unread } : {}),
  };
}

/**
 * The sentence that stops a signature when the check ran and disagreed; nothing when it agreed or
 * did not run. The command line and the browser stop on this one sentence.
 */
export function independentDisagreement(r: IndependentReport): string | undefined {
  if (!r.available || r.failed === 0) return undefined;
  return `The independent check disagrees with this proposal (${r.failed} mismatch${r.failed === 1 ? "" : "es"}). Nothing was signed. Run carried verify on the proposal and do not sign it.`;
}

/**
 * The sentence that stops a signature when the check ran and read part of the proposal and not the
 * rest; nothing when everything was read or the check did not run (that has its own sentence).
 * A person may go on past it, since nothing disagreed: the rest stands on the TypeScript decode
 * and the typed id alone.
 */
export function independentNotRead(r: IndependentReport): string | undefined {
  if (!r.available || r.failed > 0 || (r.unread ?? 0) === 0) return undefined;
  return `The second check ran but did not read ${r.unread === 1 ? "one part" : `${r.unread} parts`} of this proposal, so nothing recomputed ${r.unread === 1 ? "it" : "them"}.`;
}

// ---------------------------------------------------------------- what the second implementation read

/** What the checker never covers, said at the end of every chunk's line. */
export const CHECKER_SCOPE =
  "The checker does not read the sentences above and does not work out how an amount displays in a token's decimals.";

/**
 * One line for each chunk saying what the second implementation recomputed and compared, and what
 * it did not read, both from the rows it returned and never from the kind of proposal. A chunk it
 * returned no reading of says so: nothing is claimed about what is in it. A check that did not run
 * says that nothing was recomputed.
 */
export function independentCoverage(p: Proposal, report: IndependentReport): string[] {
  const many = p.chunks.length > 1;
  return p.chunks.map((chunk, i) => {
    // An executed chunk is read like any other: its signed bytes are still on the proposal, and the
    // second implementation recomputes and compares them. Nothing is left to sign or send for it.
    const at = `${many ? `Chunk ${i + 1}: ` : ""}${chunk.state === "executed" ? "already executed, nothing is left to sign or send, and the signed bytes were still read again: " : ""}`;
    if (!report.available) {
      return `${at}the second implementation did not run: nothing in this chunk was recomputed by it.`;
    }
    const rows = report.checks.filter((c) => c.chunk === i);
    const bad = rows.filter((c) => !c.ok && !c.unread).map((c) => c.what);
    const good = [...new Set(rows.filter((c) => c.ok).map((c) => c.what))];
    const notRead = rows.filter((c) => c.unread);
    const read =
      bad.length > 0
        ? `it DISAGREES on ${bad.join(", ")}`
        : good.length === 0
          ? "it compared nothing"
          : `it recomputed and compared ${good.join(", ")}`;
    const unread = notRead.map((c) => `${c.what}: ${c.detail}`);
    return `${at}${read}${unread.length > 0 ? `; it did not read ${unread.join("; ")}` : ""}. ${CHECKER_SCOPE}`;
  });
}
