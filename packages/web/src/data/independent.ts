import {
  compareIndependent,
  type IndependentCheck,
  type IndependentReport,
  independentCoverage,
  independentDisagreement,
  independentNotRead,
  independentNotRun,
  independentRequests,
  type Proposal,
  VERSION_REQUEST,
} from "@motion-carried/core";

/**
 * The independent check in the browser: the second implementation (contracts/digest-check, written
 * in Rust) compiled to WebAssembly, loaded from this site. The file is hashed before it is
 * compiled and the hash must be the one the build records; the program then answers the same
 * request lines the command line asks the native program, and the same comparison reads them.
 *
 * What it guards against: a fault in one of the two implementations, since both would have to be
 * wrong in the same way. What it does not guard against: a site that serves a changed page and a
 * changed checker together, because both come from the same site. Nothing here throws into the
 * page: a check that cannot run is a report that says why, except a file that is not the recorded
 * one, which is a failed check.
 */

/** What the build records about the checker file (contracts/artifacts/digest_check.toolchain.json). */
export interface CheckerRecord {
  readonly sha256: string;
  /** What the file's `version` answer must be: the hash of the source files it was built from. */
  readonly sourceStamp: string;
}

export interface CheckerSource {
  readonly record: CheckerRecord;
  /** The file's bytes, or a rejection that says why they could not be had. */
  readonly bytes: () => Promise<Uint8Array>;
}

/** The row a file that is not the recorded one is reported on. */
export const CHECKER_FILE_ROW = "the independent checker file";

/** The longest the file may take to be fetched, hashed and compiled. */
export const LOAD_SECONDS = 20;

const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d];

interface Exports {
  readonly memory: WebAssembly.Memory;
  readonly alloc: (len: number) => number;
  readonly answer_line: (ptr: number, len: number) => number;
  readonly release: (ptr: number, len: number) => void;
}

type Loaded =
  | { readonly kind: "ready"; readonly ask: (line: string) => string }
  | { readonly kind: "refused"; readonly report: IndependentReport };

const hexOfBytes = (b: Uint8Array): string =>
  Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

const reasonOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const failedFile = (detail: string): IndependentReport => ({
  available: true,
  checks: [{ chunk: 0, what: CHECKER_FILE_ROW, ok: false, detail }],
  failed: 1,
});

function exportsOf(instance: WebAssembly.Instance): Exports | undefined {
  const x = instance.exports as Partial<Exports>;
  return x.memory instanceof WebAssembly.Memory &&
    typeof x.alloc === "function" &&
    typeof x.answer_line === "function" &&
    typeof x.release === "function"
    ? (x as Exports)
    : undefined;
}

/** One request line in, one answer line out, through the program's memory. */
function askerOf(x: Exports): (line: string) => string {
  return (line) => {
    const request = new TextEncoder().encode(line);
    const at = x.alloc(request.length);
    // The memory may have grown while the block was made: take the buffer afresh each time.
    new Uint8Array(x.memory.buffer, at, request.length).set(request);
    const out = x.answer_line(at, request.length);
    const size = new DataView(x.memory.buffer).getUint32(out, true);
    const text = new TextDecoder().decode(new Uint8Array(x.memory.buffer, out + 4, size));
    x.release(out, 4 + size);
    return text;
  };
}

async function load(source: CheckerSource): Promise<Loaded> {
  if (typeof WebAssembly === "undefined") {
    return { kind: "refused", report: independentNotRun("this browser has no WebAssembly") };
  }
  if (typeof crypto === "undefined" || crypto.subtle === undefined) {
    return {
      kind: "refused",
      report: independentNotRun(
        "this page cannot hash the checker file here (the browser offers that only on a secure connection)",
      ),
    };
  }
  let bytes: Uint8Array;
  try {
    bytes = await source.bytes();
  } catch (e) {
    return {
      kind: "refused",
      report: independentNotRun(`the checker file could not be fetched (${reasonOf(e)})`),
    };
  }
  // Something that is not a WebAssembly file at all (an error page in its place) is a file that is
  // missing, not a file that was changed.
  if (bytes.length < 4 || !WASM_MAGIC.every((b, i) => bytes[i] === b)) {
    return {
      kind: "refused",
      report: independentNotRun(
        "the checker file could not be fetched (the site did not serve it)",
      ),
    };
  }
  const found = hexOfBytes(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>)),
  );
  if (found !== source.record.sha256) {
    return {
      kind: "refused",
      report: failedFile(
        `this build records sha256 ${source.record.sha256}, the file served is ${found}; it was changed, so it is not used`,
      ),
    };
  }
  let ask: (line: string) => string;
  try {
    const { instance } = await WebAssembly.instantiate(bytes as Uint8Array<ArrayBuffer>, {});
    const x = exportsOf(instance);
    if (!x) {
      return {
        kind: "refused",
        report: independentNotRun("the checker file does not have the functions the page calls"),
      };
    }
    ask = askerOf(x);
  } catch (e) {
    return {
      kind: "refused",
      report: independentNotRun(
        `the checker file could not be started in this browser (${reasonOf(e)})`,
      ),
    };
  }
  const stamp = ask(VERSION_REQUEST);
  if (stamp !== source.record.sourceStamp) {
    return {
      kind: "refused",
      report: failedFile(
        `this build records the source stamp ${source.record.sourceStamp}, the file says ${stamp}`,
      ),
    };
  }
  return { kind: "ready", ask };
}

/**
 * A check that loads the file on first use and keeps it. A load that failed is tried again on the
 * next proposal, so a connection that came back is not held against the page for ever.
 */
export function browserChecker(source: CheckerSource, seconds = LOAD_SECONDS): BrowserChecker {
  let loading: Promise<Loaded> | undefined;
  const loadOnce = (): Promise<Loaded> => {
    if (loading) return loading;
    const attempt = new Promise<Loaded>((resolve) => {
      const timer = setTimeout(
        () =>
          resolve({
            kind: "refused",
            report: independentNotRun(`the checker file was not ready within ${seconds} seconds`),
          }),
        seconds * 1000,
      );
      load(source).then(
        (l) => {
          clearTimeout(timer);
          resolve(l);
        },
        (e) => {
          clearTimeout(timer);
          resolve({
            kind: "refused",
            report: independentNotRun(`the checker file could not be loaded (${reasonOf(e)})`),
          });
        },
      );
    });
    loading = attempt;
    void attempt.then((l) => {
      if (l.kind === "refused" && l.report.failed === 0) loading = undefined;
    });
    return attempt;
  };
  const check = async (p: Proposal): Promise<IndependentReport> => {
    const loaded = await loadOnce();
    if (loaded.kind === "refused") return loaded.report;
    let answers: string[];
    try {
      answers = independentRequests(p).map((line) => loaded.ask(line));
    } catch (e) {
      // A program that trapped is not used again: its memory cannot be trusted.
      loading = undefined;
      return {
        available: true,
        checks: [
          {
            chunk: 0,
            what: "recompute",
            ok: false,
            detail: `the checker failed: ${reasonOf(e)}`,
          },
        ],
        failed: 1,
      };
    }
    return compareIndependent(p, answers);
  };
  return { record: source.record, check };
}

/** A check that loads its file when first asked, and the record that file must match. */
export interface BrowserChecker {
  readonly record: CheckerRecord;
  readonly check: (p: Proposal) => Promise<IndependentReport>;
}

/** What a page shows and a signature waits on: the report, its words, and the sentence that stops an approval. */
export interface IndependentResult {
  readonly report: IndependentReport;
  /** The result in the words of the command line's screen. */
  readonly text: string;
  /** What the check guards against and what it does not. */
  readonly scope: string;
  /**
   * Why an approval or a post is refused now: the check ran and disagreed (no way past it), or it
   * could not run or did not read part of the proposal (a person may go on, see `overridable`).
   */
  readonly blocked: string | undefined;
  /** True when `blocked` is only because the check did not run or did not read all of it: a ticked box may go on without it. */
  readonly overridable: boolean;
  /** True once the person ticked the box and goes on without the second check. */
  readonly skipped: boolean;
  /** One line for each chunk: what the second implementation recomputed and compared, and what it did not read. */
  readonly coverage: readonly string[];
}

/** The sentence that stops signing when the second check could not run, and says how to go on. */
export const NOT_RUN_BLOCK =
  'The second check could not run, so approving and posting are blocked here. Tick "Approve without the second check" to go on, or run carried verify on the proposal.';

/** The sentence that stops signing when the check ran and did not read part of the proposal. */
function notReadBlock(r: IndependentReport): string | undefined {
  const said = independentNotRead(r);
  return said === undefined
    ? undefined
    : `${said} Approving and posting are blocked here. Tick "Approve without the second check" to go on, or run carried verify on the proposal.`;
}

/** What the box costs, in one sentence, next to it. */
export const WITHOUT_CHECK_SENTENCE =
  "Approving without the second check means nothing in this proposal was recomputed by a second implementation: only the TypeScript decode stands behind what you are about to sign.";

/** The same result once the person ticked the box: a check that did not run no longer stops signing. A check that disagreed still does. */
export function goOnWithout(r: IndependentResult): IndependentResult {
  return r.overridable ? { ...r, blocked: undefined, skipped: true } : r;
}

/** The result with its coverage lines made from what the checker returned for each chunk. */
export function withCoverage(r: IndependentResult, p: Proposal): IndependentResult {
  return { ...r, coverage: independentCoverage(p, r.report) };
}

/** Run the check, never throwing; without a checker it reports that it did not run. */
export async function runIndependent(
  checker: BrowserChecker | undefined,
  p: Proposal,
): Promise<IndependentResult> {
  let report: IndependentReport;
  try {
    report = checker
      ? await checker.check(p)
      : independentNotRun("this app was started without the checker file");
  } catch (e) {
    report = independentNotRun(`the check could not be run (${reasonOf(e)})`);
  }
  return {
    report,
    text: independentText(report, checker?.record, p.id),
    scope: INDEPENDENT_SCOPE,
    blocked:
      independentDisagreement(report) ?? (report.available ? notReadBlock(report) : NOT_RUN_BLOCK),
    overridable: !report.available || (report.failed === 0 && (report.unread ?? 0) > 0),
    skipped: false,
    coverage: [],
  };
}

// ---------------------------------------------------------------- the words

/** The first twelve characters of a hash, for a sentence. */
const shortHash = (h: string): string => h.slice(0, 12);

const rowText = (c: IndependentCheck): string => `chunk ${c.chunk + 1} ${c.what}: ${c.detail}`;

/**
 * What the check found, in the words of the command line's screen: how many comparisons agree and
 * which file made them, or what differs, or that it did not run and what that means.
 */
export function independentText(
  r: IndependentReport,
  record: CheckerRecord | undefined,
  proposalId: string,
): string {
  const by = `a second implementation written in Rust, compiled to WebAssembly, loaded from this site${record ? `, sha256 ${shortHash(record.sha256)}` : ""}`;
  if (!r.available) {
    return `Independent check in this browser: NOT RUN${r.reason ? `, ${r.reason}` : ""}. Nothing here was recomputed by a second implementation, so approving and posting are blocked here until you tick "Approve without the second check". Run carried verify ${proposalId} to run it.`;
  }
  const fileRow = r.checks.find((c) => c.what === CHECKER_FILE_ROW && !c.ok);
  if (fileRow) {
    return `Independent check in this browser: FAILED. The checker file is not the recorded one: ${fileRow.detail}. Do not approve this proposal here.`;
  }
  const n = r.checks.length;
  const unread = r.checks.filter((c) => c.unread);
  if (r.failed === 0) {
    const agreed = r.checks.filter((c) => c.ok);
    // What was recomputed and what was not read, chunk by chunk, is in the coverage lines under this
    // sentence; saying it here too would print the same facts twice.
    if (unread.length === 0) {
      return `Independent check in this browser (${by}): ${n} of ${n} comparisons agree.`;
    }
    return `Independent check in this browser (${by}): ${agreed.length} of ${n} comparisons agree and ${unread.length} could not be made because the checker did not read that part. Nothing disagreed.`;
  }
  const wrong = r.checks.filter((c) => !c.ok && !c.unread);
  return `Independent check in this browser (${by}): ${r.failed} of ${n} comparisons DISAGREE. Do not approve this proposal. ${wrong.map(rowText).join("; ")}.`;
}

/** What the check guards against and what it does not, shown next to its result. */
export const INDEPENDENT_SCOPE =
  "This guards against a fault in one of the two implementations: a bug in the TypeScript decode, digest or hash code, or in a library, since both would have to be wrong in the same way. It does not guard against this site serving a changed page and a changed checker together, because both come from the same site. A signer who must be safe from that runs carried verify --full from a clone, or rebuilds the file with npm run digest:wasm -- --check and compares the hash shown.";

/**
 * Whether the buttons that sign, paste or post may be pressed: what the person typed holds, and the
 * second check did not stop the screen (a check that could not run stops it until the box is ticked).
 */
export const mayPost = (
  ok: boolean,
  independent: { readonly blocked: string | undefined },
): boolean => ok && independent.blocked === undefined;
