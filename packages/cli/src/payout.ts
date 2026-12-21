import { readFileSync, statSync } from "node:fs";
import {
  TESTNET_CONTRACTS as C,
  type ChainFacts,
  checkProposalPayees as checkPayeesOfProposal,
  knownPayeesRead as coreKnownPayeesRead,
  describeRecipient,
  dustCheck,
  evaluatePreflight,
  gatherFacts,
  hasLimit,
  isClassicChunk,
  type KnownPayee,
  type KnownPayeeRead,
  loadClassicAccount,
  NATIVE,
  type ParsedPayees,
  type PayeeAsset,
  type PayeeBook,
  type PayeeLine,
  type PreflightInput,
  type PreflightReport,
  type Proposal,
  type ProposalPayeeCheck,
  type ProposalStatus,
  parseAsset,
  parseLookalikeWindow,
  parsePayeeArgs,
  parsePayeeCsv,
  preflightProposal,
  proposalPayments,
  readBaseReserve,
  readSmartState,
  renderPreflight,
  type SlotChunk,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
  tokenContractOf,
  whyText,
} from "@motion-carried/core";
import { UsageError } from "./args.js";
import { chainReaders } from "./commands/shared.js";
import type { Ctx } from "./context.js";
import { NATIVE_UNITS } from "./context.js";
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

/** The largest payee file read, in bytes: a list is a few hundred bytes a line, so this is far above any real one. */
const MAX_FILE_BYTES = 2_500_000;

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
    throw new UsageError(
      `${errors.length} problem${errors.length === 1 ? "" : "s"} in the payee list; nothing was checked against the chain:\n${errors.map((e) => `  ${e}`).join("\n")}`,
    );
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

type SmartInput = NonNullable<PreflightInput["smart"]>;

export interface PreflightRun {
  readonly report: PreflightReport;
  readonly facts: ChainFacts;
  /** Notes before the report: the reach of the known-payee list, an unavailable dust guard. Already part of `text`. */
  readonly notes: readonly string[];
  readonly text: string;
  /** The decimals the payout's amounts were read with: the token's own, from the chain (seven for XLM and classic assets). */
  readonly decimals: number;
  /** The smart payout's token contract, or undefined for a classic payout. */
  readonly token?: string;
}

/** Read the chain once for the whole list and evaluate every rule. */
export async function preflightPayout(
  ctx: Ctx,
  p: {
    readonly kind: "classic" | "smart";
    readonly treasury: string;
    readonly lines: readonly PayeeLine[];
    readonly allowCreate?: boolean;
    readonly createsAccounts?: ReadonlySet<string>;
    readonly rule?: number;
    readonly batchContract?: string;
    /** The decimals the person expects of the token (--decimals): refused when the token says otherwise. */
    readonly decimals?: number;
    readonly payeesDir?: string;
    readonly lookalike?: string;
    readonly label?: string;
    /** Classic: the fee in stroops the treasury itself pays, as the proposal's transactions carry it (see PreflightInput). */
    readonly treasuryFee?: bigint;
  },
): Promise<PreflightRun> {
  const server = ctx.rpc();
  const facts = await gatherFacts(server, {
    lines: p.lines,
    treasury: p.treasury,
    kind: p.kind,
    network: ctx.network,
    source: TESTNET_READ_SOURCE,
  });
  const known = await knownPayeesRead(ctx, p.treasury, p.kind, p.payeesDir);
  const dust = await dustCheck(() => ctx.client(false), p.treasury);
  const notes = [...known.notes];
  for (const u of known.unavailable)
    notes.push(
      `known payees: ${u} could not be read, so the first-payment and look-alike checks run on less.`,
    );
  if (dust.unavailable) notes.push(`dust guard unavailable: ${dust.unavailable}`);
  let smart: SmartInput | undefined;
  let decimals = 7;
  let token: string | undefined;
  if (p.kind === "smart") {
    token = tokenContractOf(p.lines[0]?.asset ?? NATIVE, ctx.network.passphrase);
    const own = facts.decimals.get(token);
    if (own !== undefined) decimals = own;
    if (p.decimals !== undefined && own !== undefined && p.decimals !== own) {
      throw new UsageError(
        `--decimals ${p.decimals} does not match the token: it reports ${own} decimals. Nothing was checked or sent. Leave --decimals out (the token's own number is read from the chain and used), or pass ${own}.`,
      );
    }
    smart = { batchContracts: p.batchContract ? [p.batchContract] : [] };
    const state = await readSmartState(
      server,
      ctx.network,
      p.treasury,
      TESTNET_READ_SOURCE,
      TESTNET_POLICIES,
      { units: NATIVE_UNITS },
    );
    const rule = state.rules.find((r) => r.id === (p.rule ?? 0));
    const room = rule && hasLimit(rule) ? state.headroom?.[rule.id] : undefined;
    if (room) {
      smart = {
        ...smart,
        headroom: {
          headroom: room,
          token,
          unit: { symbol: token === C.nativeAsset ? "XLM" : "", decimals },
        },
      };
    }
  }
  const window = lookalikeWindow(p.lookalike);
  const baseReserve = p.kind === "classic" ? await readBaseReserve(ctx.horizon()) : undefined;
  const report = evaluatePreflight(
    {
      kind: p.kind,
      treasury: p.treasury,
      lines: p.lines,
      networkPassphrase: ctx.network.passphrase,
      allowCreate: p.allowCreate === true,
      ...(p.createsAccounts ? { createsAccounts: p.createsAccounts } : {}),
      known: known.known,
      ...(dust.suspects.length > 0 ? { dustSenders: dust.suspects } : {}),
      ...(window ? { lookalike: window } : {}),
      ...(p.label ? { label: p.label } : {}),
      ...(p.treasuryFee !== undefined ? { treasuryFee: p.treasuryFee } : {}),
      ...(baseReserve !== undefined ? { baseReserve } : {}),
      ...(smart ? { smart } : {}),
    },
    facts,
  );
  const body = renderPreflight(report, p.label ? { label: p.label } : {});
  return {
    report,
    facts,
    notes,
    text: [...notes.map((n) => `NOTE  ${n}`), body].join("\n"),
    decimals,
    ...(token ? { token } : {}),
  };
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
export async function openSlots(
  ctx: Ctx,
  treasury: string,
  /** Also read the proposals that were cancelled (invalidated) but whose signed transactions are still valid: they hold their numbers until they expire. */
  opts: { readonly withClosed?: boolean } = {},
): Promise<{
  readonly chunks: SlotChunk[];
  readonly accountSequence: bigint;
  /** True when the treasury has more proposals than are read; the chunks are the first ones only. */
  readonly truncated: boolean;
}> {
  const account = await loadClassicAccount(ctx.horizon(), treasury);
  const accountSequence = BigInt(account.sequence);
  const chunks: SlotChunk[] = [];
  let truncated = false;
  const read = async (
    status: "open" | readonly ProposalStatus[],
    closed: boolean,
  ): Promise<void> => {
    const list = await ctx.client(false).listAll(treasury, { status });
    truncated ||= list.truncated;
    for (const item of list.items) {
      const view = await ctx.client(false).get(item.id);
      if (view.unchanged) continue;
      const p = view.view.proposal;
      if (p.kind !== "classic") continue;
      for (const c of p.chunks) {
        if (!isClassicChunk(c.signable)) continue;
        const sequence = BigInt(c.signable.sequence);
        if (closed && (c.state === "executed" || sequence <= accountSequence)) continue;
        chunks.push({
          proposal: p.id,
          chunk: c.index + 1,
          sequence,
          maxTime: c.signable.maxTime,
          state: c.state,
          ...(closed ? { closed: true } : {}),
        });
      }
    }
  };
  await read("open", false);
  if (opts.withClosed) await read(["invalidated"], true);
  return { chunks, accountSequence, truncated };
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
