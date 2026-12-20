import { readFileSync, statSync } from "node:fs";
import {
  TESTNET_CONTRACTS as C,
  type ChainFacts,
  checkPayees,
  type DustSuspect,
  describeRecipient,
  dustSendersOfMovements,
  evaluatePreflight,
  formatAmount,
  gatherFacts,
  hasLimit,
  isClassicChunk,
  type KnownPayee,
  knownFromPayments,
  loadClassicAccount,
  movementFromJson,
  NATIVE,
  type ParsedPayees,
  type PayeeAsset,
  type PayeeFinding,
  type PayeeLine,
  type PreflightInput,
  type PreflightReport,
  type Proposal,
  type ProposalStatus,
  parseAsset,
  parsePayeeArgs,
  parsePayeeCsv,
  proposalPayments,
  readBaseReserve,
  readSmartState,
  renderPreflight,
  type SlotChunk,
  TESTNET_POLICIES,
  TESTNET_READ_SOURCE,
  tokenContractOf,
} from "@motion-carried/core";
import { UsageError } from "./args.js";
import type { Ctx } from "./context.js";
import { NATIVE_UNITS } from "./context.js";
import { knownFromBook, loadBook, payeesDirectory, saveBook, withPayee } from "./payees.js";
import { privateReadsHint } from "./private-hint.js";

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

/** "HEAD,TAIL" as numbers, or undefined for the default window. */
export function lookalikeWindow(
  text: string | undefined,
): { head: number; tail: number } | undefined {
  if (text === undefined) return undefined;
  const m = /^(\d+),(\d+)$/.exec(text);
  const head = Number(m?.[1]);
  const tail = Number(m?.[2]);
  if (!m || head < 1 || tail < 1 || head + tail > 40)
    throw new UsageError(`"${text}" is not HEAD,TAIL: two whole numbers such as 5,4.`);
  return { head, tail };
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

/** Why a read failed, in one plain line: the cause, not a stack. */
const whyText = (e: unknown): string =>
  (e instanceof Error ? e.message : String(e)).split("\n")[0] as string;

export interface DustCheck {
  readonly suspects: readonly DustSuspect[];
  /** Why the guard could not run (no books at the pool, or the read failed); undefined when it ran. */
  readonly unavailable?: string;
}

/**
 * Addresses that look like address poisoning in this treasury's books at the pool: they sent dust
 * and little else and were never paid (see DUST_SENDER_ALLOWANCE). When the pool has no books for
 * the treasury, or the read fails, the guard did not run and the answer says why: a missing guard is
 * not a clean result.
 */
export async function dustCheck(ctx: Ctx, treasury: string): Promise<DustCheck> {
  try {
    const client = ctx.client(false);
    await client.bookStatus(treasury);
    const moves = (await client.movements(treasury)).map(movementFromJson);
    return { suspects: dustSendersOfMovements(moves) };
  } catch (e) {
    return { suspects: [], unavailable: whyText(e) };
  }
}

/**
 * The same, as bare addresses, for callers that only compare. A guard that could not run says so on
 * the error stream ("dust guard unavailable: <why>"): it never returns an empty list silently.
 */
export async function dustSendersOf(ctx: Ctx, treasury: string): Promise<string[]> {
  const r = await dustCheck(ctx, treasury);
  if (r.unavailable) ctx.io.err(`NOTE  dust guard unavailable: ${r.unavailable}\n`);
  return r.suspects.map((s) => s.address);
}

/** How many executed proposals of the pool, and how many payments of Horizon, the known-payee check reads at most. */
const KNOWN_POOL_PROPOSALS = 20;
const KNOWN_HORIZON_PAGE = 200;
const KNOWN_HORIZON_PAGES = 3;

export interface KnownPayeeRead {
  readonly known: KnownPayee[];
  /** Plain sentences about how far back the list reaches, or which source could not be read. Print them. */
  readonly notes: string[];
  /** Sources that could not be read at all (each a plain reason): the check ran on less than it should. */
  readonly unavailable: string[];
}

/**
 * Addresses this treasury has paid, from the pool's executed proposals, the chain (classic) and the
 * local book, with how far back the first two reach: an address paid earlier than that counts as new.
 */
export async function knownPayeesRead(
  ctx: Ctx,
  treasury: string,
  kind: "classic" | "smart",
  payeesDir?: string,
): Promise<KnownPayeeRead> {
  const out: KnownPayee[] = [];
  const notes: string[] = [];
  const unavailable: string[] = [];
  let poolMore = false;
  let poolRead = 0;
  try {
    const client = ctx.client(false);
    const list = await client.list(treasury, { status: ["executed"], limit: KNOWN_POOL_PROPOSALS });
    poolMore = list.next !== undefined;
    for (const item of list.items) {
      try {
        const view = await client.get(item.id);
        if (!view.unchanged)
          out.push(...knownFromPayments(proposalPayments(view.view.proposal), "pool"));
        poolRead++;
      } catch {
        // One proposal that cannot be read does not stop the others.
      }
    }
    if (poolRead < list.items.length) {
      notes.push(
        `${list.items.length - poolRead} executed proposals could not be read from the pool.`,
      );
    }
  } catch (e) {
    unavailable.push(`the pool's executed proposals (${whyText(e)})`);
  }
  let horizonMore = false;
  let horizonRead = 0;
  if (kind === "classic") {
    try {
      let page = await ctx
        .horizon()
        .payments()
        .forAccount(treasury)
        .order("desc")
        .limit(KNOWN_HORIZON_PAGE)
        .call();
      for (let i = 0; i < KNOWN_HORIZON_PAGES; i++) {
        const sent = page.records.flatMap((r) => {
          const rec = r as unknown as {
            type: string;
            from?: string;
            to?: string;
            account?: string;
            funder?: string;
          };
          if (rec.type === "payment" && rec.from === treasury && rec.to) return [{ to: rec.to }];
          if (rec.type === "create_account" && rec.funder === treasury && rec.account)
            return [{ to: rec.account }];
          return [];
        });
        horizonRead += page.records.length;
        out.push(...knownFromPayments(sent, "chain"));
        if (page.records.length < KNOWN_HORIZON_PAGE) break;
        if (i === KNOWN_HORIZON_PAGES - 1) {
          horizonMore = true;
          break;
        }
        page = await page.next();
      }
    } catch (e) {
      unavailable.push(`the treasury's payments on Horizon (${whyText(e)})`);
    }
  }
  try {
    out.push(...knownFromBook(loadBook(payeesDirectory(payeesDir), ctx.network.name, treasury)));
  } catch (e) {
    // A damaged book is reported by the payee commands too; here it only means fewer known payees.
    unavailable.push(`the payee book on this machine (${whyText(e)})`);
  }
  if (poolMore || horizonMore) {
    notes.push(
      `Known payees are based on the last ${poolRead} executed pool proposals${poolMore ? " (there are more)" : ""}${kind === "classic" ? ` and the last ${horizonRead} Horizon payments${horizonMore ? " (there are more)" : ""}` : ""}, and your payee book here. An address paid before that counts as a first payment.`,
    );
  }
  const seen = new Set<string>();
  return {
    known: out.filter((k) => {
      const dup = seen.has(k.address) && !k.name;
      seen.add(k.address);
      return !dup;
    }),
    notes,
    unavailable,
  };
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
  const dust = await dustCheck(ctx, p.treasury);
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

export interface ProposalPayeeFinding extends PayeeFinding {
  /** True for a look-alike of a known payee and for an address that only ever sent dust: the signer must confirm it. */
  readonly critical: boolean;
}

export interface ProposalPayeeCheck {
  /** Every finding, critical ones included, with the full address and the line (the payment's position among the unexecuted payments). */
  readonly findings: readonly ProposalPayeeFinding[];
  /** Full addresses this treasury has never paid: the signer types their last characters. */
  readonly firstPayees: readonly string[];
  readonly critical: readonly ProposalPayeeFinding[];
  /** Plain reasons a source could not be read; the check ran on less, and the screen must say so. */
  readonly unavailable: readonly string[];
  /** How far back the known-payee list reaches, when it does not reach the beginning. */
  readonly notes: readonly string[];
}

/**
 * The payee guard for an existing proposal, as the signer who approves it needs it: the same
 * checks the creator saw (look-alike of a known payee, first payment, address that only sent dust,
 * the person's payee book), run on the payments the proposal's signed material makes and have not
 * run yet. Nothing is refused here; the caller requires the typed confirmation.
 */
export async function checkProposalPayees(
  ctx: Ctx,
  p: Proposal,
  opts: { readonly payeesDir?: string; readonly lookalike?: string } = {},
): Promise<ProposalPayeeCheck> {
  const { lines } = openPayments(p);
  if (lines.length === 0) {
    return { findings: [], firstPayees: [], critical: [], unavailable: [], notes: [] };
  }
  const known = await knownPayeesRead(ctx, p.treasury, p.kind, opts.payeesDir);
  const dust = await dustCheck(ctx, p.treasury);
  const dustMap = new Map(dust.suspects.map((d) => [d.address, d.reason] as const));
  const window = lookalikeWindow(opts.lookalike);
  const findings = checkPayees(lines, known.known, window, dustMap).map((f) => ({
    ...f,
    critical: f.severity === "critical",
  }));
  const unavailable = [
    ...known.unavailable.map((u) => `known payees: ${u}`),
    ...(dust.unavailable ? [`dust guard unavailable: ${dust.unavailable}`] : []),
  ];
  return {
    findings,
    firstPayees: [
      ...new Set(findings.filter((f) => f.code === "first-payment").map((f) => f.address)),
    ],
    critical: findings.filter((f) => f.critical),
    unavailable,
    notes: known.notes,
  };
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
    if (!closed && list.items.length === 0) privateReadsHint(ctx, treasury);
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

/**
 * The payments of a proposal that have not run yet, as payee lines, with the destinations its
 * transactions create. Each line carries the exact base units the transactions move (`units`) and
 * whether its operation creates the account (`creates`); `amount` is only a rendering with seven
 * places, so a token with another scale is judged by what it will really move.
 */
export function openPayments(p: Proposal): { lines: PayeeLine[]; creates: Set<string> } {
  const lines: PayeeLine[] = [];
  const creates = new Set<string>();
  for (const x of proposalPayments(p)) {
    if (p.chunks[x.chunk]?.state === "executed") continue;
    if (x.createsAccount) creates.add(x.to);
    lines.push({
      line: lines.length + 1,
      to: x.to,
      amount: formatAmount(x.units),
      units: x.units,
      creates: x.createsAccount,
      asset: x.asset,
      ...(x.memo ? { memo: x.memo } : {}),
    });
  }
  return { lines, creates };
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
