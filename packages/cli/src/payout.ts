import { readFileSync, statSync } from "node:fs";
import {
  checkProposalPayees as checkPayeesOfProposal,
  knownPayeesRead as coreKnownPayeesRead,
  openSlots as coreOpenSlots,
  preflightPayout as corePreflightPayout,
  describeRecipient,
  dustCheck,
  type KnownPayee,
  type KnownPayeeRead,
  MAX_LIST_BYTES,
  NATIVE,
  type ParsedPayees,
  type PayeeAsset,
  type PayeeBook,
  type PayeeLine,
  type PayoutEnv,
  type PreflightParams,
  type PreflightRun,
  type Proposal,
  type ProposalPayeeCheck,
  parseAsset,
  parseLookalikeWindow,
  parsePayeeArgs,
  parsePayeeCsv,
  payeeListProblemsText,
  preflightProposal,
  proposalPayments,
  ReadRefused,
  type SlotChunk,
  whyText,
} from "@motion-carried/core";
import { UsageError } from "./args.js";
import { chainReaders } from "./commands/shared.js";
import type { Ctx } from "./context.js";
import { knownFromBook, loadBook, payeesDirectory, saveBook, withPayee } from "./payees.js";

/** Options every command that takes a payee list shares. */
export const PAYEE_OPTIONS = {
  payee: {
    type: "list",
    value: "ADDRESS:AMOUNT",
    help: 'one payment; repeat for more. Or quote "address,amount,asset,memo"',
  },
  "payees-file": {
    type: "string",
    value: "FILE",
    help: "a CSV file: address,amount[,asset[,memo]] (see the README)",
  },
  asset: {
    type: "string",
    value: "XLM|CODE:ISSUER",
    help: "asset of lines that name none (default XLM)",
  },
  token: {
    type: "string",
    value: "CONTRACT",
    help: "smart: pay this token contract instead of XLM",
  },
  decimals: {
    type: "number",
    value: "N",
    help: "smart: the decimals you expect of --token. The token's own number is read from the chain and used; a different number here is refused",
  },
  "create-accounts": {
    type: "boolean",
    help: "classic: let an XLM line to a missing account create it (at least 1 XLM)",
  },
  lookalike: {
    type: "string",
    value: "HEAD,TAIL",
    help: "how many leading and trailing characters make two addresses look alike (default 5,4); lower is stricter",
  },
  "payees-dir": { type: "string", value: "DIR", help: "where the payee book is kept" },
} as const;

type PayeeOptions = {
  readonly payee?: readonly string[] | undefined;
  readonly "payees-file"?: string | undefined;
  readonly asset?: string | undefined;
  readonly token?: string | undefined;
  readonly decimals?: number | undefined;
  readonly "create-accounts"?: boolean | undefined;
  readonly "payees-dir"?: string | undefined;
  readonly lookalike?: string | undefined;
};

/** "HEAD,TAIL" as numbers, or undefined for the default window; a bad value is a usage error. */
export function lookalikeWindow(
  text: string | undefined,
): { head: number; tail: number } | undefined {
  try {
    return parseLookalikeWindow(text);
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e));
  }
}

/** The largest payee file read, in bytes: core's limit, the same one a browser applies. */
const MAX_FILE_BYTES = MAX_LIST_BYTES;

function readListFile(path: string): string {
  try {
    if (statSync(path).size > MAX_FILE_BYTES) {
      throw new UsageError(
        `${path} is larger than ${MAX_FILE_BYTES} bytes. Split the payout into several lists.`,
      );
    }
    return readFileSync(path, "utf8");
  } catch (e) {
    if (e instanceof UsageError) throw e;
    throw new UsageError(`Cannot read ${path}: ${(e as Error).message}`);
  }
}

function defaultAssetOf(o: PayeeOptions): PayeeAsset {
  try {
    if (o.token) return parseAsset(o.token);
    if (o.asset) return parseAsset(o.asset);
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  return NATIVE;
}

/**
 * Read the file and the command-line entries as one list. Entries from the command line continue
 * the numbering after the file's last line, so every line number in an error, a warning or a report
 * is unique and means one thing.
 */
function readLists(
  o: PayeeOptions,
  kind: "classic" | "smart",
): { readonly lines: PayeeLine[]; readonly errors: string[]; readonly warnings: string[] } {
  const defaultAsset = defaultAssetOf(o);
  const opts = { kind, defaultAsset } as const;
  const results: ParsedPayees[] = [];
  let next = 1;
  if (o["payees-file"]) {
    const text = readListFile(o["payees-file"]);
    results.push(parsePayeeCsv(text, opts));
    next = text.replace(/^\uFEFF/, "").split("\n").length + 1;
  }
  if (o.payee && o.payee.length > 0)
    results.push(parsePayeeArgs(o.payee, { ...opts, firstLine: next }));
  if (results.length === 0) {
    throw new UsageError(
      "Give the payees: --payees-file FILE.csv, or --payee ADDRESS:AMOUNT (repeat for more).",
    );
  }
  return {
    lines: results.flatMap((r) => [...r.lines]),
    errors: results.flatMap((r) => r.errors.map((e) => e.message)),
    warnings: results.flatMap((r) => r.warnings.map((w) => w.message)),
  };
}

/** Read the payee list from the options. Every problem is reported at once, each with its line. */
export function readPayees(o: PayeeOptions, kind: "classic" | "smart"): readonly PayeeLine[] {
  const { lines, errors } = readLists(o, kind);
  if (errors.length > 0) {
    throw new UsageError(payeeListProblemsText(errors));
  }
  return lines;
}

export function listWarnings(o: PayeeOptions, kind: "classic" | "smart"): string[] {
  return readLists(o, kind).warnings;
}

/**
 * The same, as bare addresses, for callers that only compare. A guard that could not run says so on
 * the error stream ("dust guard unavailable: <why>"): it never returns an empty list silently.
 */
export async function dustSendersOf(ctx: Ctx, treasury: string): Promise<string[]> {
  const r = await dustCheck(() => ctx.client(false), treasury);
  if (r.unavailable) ctx.io.err(`NOTE  dust guard unavailable: ${r.unavailable}\n`);
  return r.suspects.map((s) => s.address);
}

/** The person's payee book on this machine, as the guard reads it; a damaged book is reported by the payee commands too, here it only means fewer known payees. */
function bookOf(ctx: Ctx, treasury: string, payeesDir?: string): PayeeBook {
  try {
    return {
      label: "your payee book here",
      known: knownFromBook(loadBook(payeesDirectory(payeesDir), ctx.network.name, treasury)),
    };
  } catch (e) {
    return {
      label: "your payee book here",
      known: [],
      unavailable: [`the payee book on this machine (${whyText(e)})`],
    };
  }
}

/** The addresses this treasury has paid, read through core and joined with this machine's payee book. */
export function knownPayeesRead(
  ctx: Ctx,
  treasury: string,
  kind: "classic" | "smart",
  payeesDir?: string,
): Promise<KnownPayeeRead> {
  return coreKnownPayeesRead(
    () => ctx.client(false),
    chainReaders(ctx),
    treasury,
    kind,
    bookOf(ctx, treasury, payeesDir),
  );
}

/** The known payees alone (see knownPayeesRead for how far back they reach). */
export async function knownPayees(
  ctx: Ctx,
  treasury: string,
  kind: "classic" | "smart",
  payeesDir?: string,
): Promise<KnownPayee[]> {
  return (await knownPayeesRead(ctx, treasury, kind, payeesDir)).known;
}

export type { PreflightRun };

/** What core's payout functions need from this machine: the readers, the pool, the clock and this machine's payee book. */
export function payoutEnv(ctx: Ctx, treasury: string, payeesDir?: string): PayoutEnv {
  return {
    network: ctx.network,
    readers: chainReaders(ctx),
    client: () => ctx.client(false),
    now: () => ctx.now(),
    book: bookOf(ctx, treasury, payeesDir),
  };
}

/** A refusal core words as a plain sentence is a usage error here. */
export async function asUsage<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof ReadRefused) throw new UsageError(e.message);
    throw e;
  }
}

/** Read the chain once for the whole list and evaluate every rule (core's `preflightPayout`, with this machine's book). */
export function preflightPayout(
  ctx: Ctx,
  p: PreflightParams & { readonly payeesDir?: string },
): Promise<PreflightRun> {
  return asUsage(() => corePreflightPayout(payoutEnv(ctx, p.treasury, p.payeesDir), p));
}

/** The payments a proposal still has to make, checked against the chain now (core's `preflightProposal`), with this machine's payee book on top. Undefined when none is left. */
export function preflightOpenPayments(
  ctx: Ctx,
  p: Proposal,
  opts: { readonly treasuryFee?: bigint } = {},
): ReturnType<typeof preflightProposal> {
  return preflightProposal(chainReaders(ctx), () => ctx.client(false), ctx.network, p, {
    book: bookOf(ctx, p.treasury),
    ...opts,
  });
}

/** The payee guard for a proposal a signer approves (see core's `checkProposalPayees`), with this machine's payee book on top. */
export function checkProposalPayees(
  ctx: Ctx,
  p: Proposal,
  opts: { readonly payeesDir?: string; readonly lookalike?: string } = {},
): Promise<ProposalPayeeCheck> {
  const lookalike = lookalikeWindow(opts.lookalike);
  return checkPayeesOfProposal(() => ctx.client(false), chainReaders(ctx), p, {
    book: bookOf(ctx, p.treasury, opts.payeesDir),
    ...(lookalike ? { lookalike } : {}),
  });
}

/** The open classic proposals of a treasury as slot chunks, with the account's current sequence number. */
export function openSlots(
  ctx: Ctx,
  treasury: string,
  opts: { readonly withClosed?: boolean } = {},
): Promise<{
  readonly chunks: SlotChunk[];
  readonly accountSequence: bigint;
  readonly truncated: boolean;
}> {
  return coreOpenSlots(payoutEnv(ctx, treasury), treasury, opts);
}

/** After a payout has run, the addresses it paid go into this machine's book, so the next list knows them. Names are kept. */
export function rememberPaid(ctx: Ctx, p: Proposal, dir?: string): number {
  const where = payeesDirectory(dir);
  let book = loadBook(where, ctx.network.name, p.treasury);
  let n = 0;
  for (const x of proposalPayments(p)) {
    if (p.chunks[x.chunk]?.state !== "executed") continue;
    const base = describeRecipient(x.to).base;
    if (!book.payees[base]) n++;
    book = withPayee(book, base, undefined, ctx.now());
  }
  if (n > 0) saveBook(where, book);
  return n;
}

/**
 * What the creator's payee guard would have said, asked again by whoever proposes or signs: a payee
 * this treasury has never paid (a standing order's payee too) must have its last 8 characters typed,
 * and a look-alike of one it has paid, or an address that only ever sent it dust, needs the id typed
 * and refuses --yes. Prints the critical findings and what could not be read.
 */
export async function payeeGate(
  ctx: Ctx,
  p: Proposal,
): Promise<{ firstPayees?: readonly string[]; reasons?: string[]; alwaysGovernance?: boolean }> {
  const check = await checkProposalPayees(ctx, p);
  for (const f of check.critical) ctx.io.err(`CRITICAL: ${f.message}\n`);
  for (const u of check.unavailable) ctx.io.err(`NOTE: ${u}\n`);
  return {
    ...(check.firstPayees.length > 0 ? { firstPayees: check.firstPayees } : {}),
    ...(check.critical.length > 0
      ? {
          alwaysGovernance: true,
          reasons: check.critical.map((f) => `critical payee finding: ${f.code}`),
        }
      : {}),
  };
}
