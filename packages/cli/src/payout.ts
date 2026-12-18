import { readFileSync } from "node:fs";
import {
  TESTNET_CONTRACTS as C,
  type ChainFacts,
  describeRecipient,
  dustOnlySendersOfMovements,
  evaluatePreflight,
  formatAmount,
  gatherFacts,
  type Headroom,
  hasLimit,
  isClassicChunk,
  type KnownPayee,
  knownFromPayments,
  loadClassicAccount,
  movementFromJson,
  NATIVE,
  type ParsedPayees,
  type PayeeAsset,
  type PayeeLine,
  type PreflightInput,
  type PreflightReport,
  type Proposal,
  parseAsset,
  parsePayeeArgs,
  parsePayeeCsv,
  proposalPayments,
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
  decimals: { type: "number", value: "N", help: "smart: decimals of --token (default 7)" },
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

/** Read the payee list from the options. Every problem is reported at once, each with its line. */
export function readPayees(o: PayeeOptions, kind: "classic" | "smart"): readonly PayeeLine[] {
  let defaultAsset: PayeeAsset = NATIVE;
  try {
    if (o.token) defaultAsset = parseAsset(o.token);
    else if (o.asset) defaultAsset = parseAsset(o.asset);
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  const opts = { kind, defaultAsset } as const;
  const results: ParsedPayees[] = [];
  if (o["payees-file"]) {
    let text: string;
    try {
      text = readFileSync(o["payees-file"], "utf8");
    } catch (e) {
      throw new UsageError(`Cannot read ${o["payees-file"]}: ${(e as Error).message}`);
    }
    results.push(parsePayeeCsv(text, opts));
  }
  if (o.payee && o.payee.length > 0) results.push(parsePayeeArgs(o.payee, opts));
  if (results.length === 0) {
    throw new UsageError(
      "Give the payees: --payees-file FILE.csv, or --payee ADDRESS:AMOUNT (repeat for more).",
    );
  }
  const errors = results.flatMap((r) => r.errors);
  if (errors.length > 0) {
    throw new UsageError(
      `${errors.length} problem${errors.length === 1 ? "" : "s"} in the payee list; nothing was checked against the chain:\n${errors.map((e) => `  ${e.message}`).join("\n")}`,
    );
  }
  // Entries from the command line are numbered after the file's lines, so every line number in a report is unique.
  const offset = results[0]?.lines.length ?? 0;
  return results.flatMap((r, i) =>
    i === 0 ? r.lines : r.lines.map((l) => ({ ...l, line: l.line + offset })),
  );
}

export function listWarnings(o: PayeeOptions, kind: "classic" | "smart"): string[] {
  const out: string[] = [];
  if (o["payees-file"]) {
    out.push(
      ...parsePayeeCsv(readFileSync(o["payees-file"], "utf8"), { kind }).warnings.map(
        (w) => w.message,
      ),
    );
  }
  if (o.payee) out.push(...parsePayeeArgs(o.payee, { kind }).warnings.map((w) => w.message));
  return out;
}

/**
 * Addresses that only ever sent this treasury dust, from the pool's books when it keeps them. A
 * payee on this list is the footprint of address poisoning. Empty when the pool has no books.
 */
export async function dustSendersOf(ctx: Ctx, treasury: string): Promise<string[]> {
  try {
    const client = ctx.client(false);
    await client.bookStatus(treasury);
    return dustOnlySendersOfMovements((await client.movements(treasury)).map(movementFromJson));
  } catch {
    return [];
  }
}

/** Addresses this treasury has paid, from the pool's executed proposals, the chain (classic) and the local book. */
export async function knownPayees(
  ctx: Ctx,
  treasury: string,
  kind: "classic" | "smart",
  payeesDir?: string,
): Promise<KnownPayee[]> {
  const out: KnownPayee[] = [];
  try {
    const client = ctx.client(false);
    const list = await client.list(treasury, { status: ["executed"], limit: 20 });
    for (const item of list.items) {
      try {
        const view = await client.get(item.id);
        if (!view.unchanged)
          out.push(...knownFromPayments(proposalPayments(view.view.proposal), "pool"));
      } catch {
        // One proposal that cannot be read does not stop the others.
      }
    }
  } catch {
    // No pool answer: the chain and the book still count.
  }
  if (kind === "classic") {
    try {
      const page = await ctx
        .horizon()
        .payments()
        .forAccount(treasury)
        .order("desc")
        .limit(200)
        .call();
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
      out.push(...knownFromPayments(sent, "chain"));
    } catch {
      // Horizon unreachable: the pool and the book still count.
    }
  }
  try {
    out.push(...knownFromBook(loadBook(payeesDirectory(payeesDir), ctx.network.name, treasury)));
  } catch {
    // A damaged book is reported by the payee commands, not here.
  }
  const seen = new Set<string>();
  return out.filter((k) => {
    const dup = seen.has(k.address) && !k.name;
    seen.add(k.address);
    return !dup;
  });
}

type SmartInput = NonNullable<PreflightInput["smart"]> & {
  decimals?: Record<string, number>;
  headroom?: { headroom: Headroom; token: string; unit: { symbol: string; decimals: number } };
};

export interface PreflightRun {
  readonly report: PreflightReport;
  readonly facts: ChainFacts;
  readonly text: string;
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
    readonly decimals?: number;
    readonly payeesDir?: string;
    readonly lookalike?: string;
    readonly label?: string;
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
  const known = await knownPayees(ctx, p.treasury, p.kind, p.payeesDir);
  const dustSenders = await dustSendersOf(ctx, p.treasury);
  let smart: SmartInput | undefined;
  if (p.kind === "smart") {
    const token = tokenContractOf(p.lines[0]?.asset ?? NATIVE, ctx.network.passphrase);
    smart = { batchContracts: p.batchContract ? [p.batchContract] : [] };
    if (p.decimals !== undefined && p.decimals !== 7) smart.decimals = { [token]: p.decimals };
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
      smart.headroom = {
        headroom: room,
        token,
        unit: { symbol: token === C.nativeAsset ? "XLM" : "", decimals: p.decimals ?? 7 },
      };
    }
  }
  const report = evaluatePreflight(
    {
      kind: p.kind,
      treasury: p.treasury,
      lines: p.lines,
      networkPassphrase: ctx.network.passphrase,
      allowCreate: p.allowCreate === true,
      ...(p.createsAccounts ? { createsAccounts: p.createsAccounts } : {}),
      known,
      ...(dustSenders.length > 0 ? { dustSenders } : {}),
      ...(lookalikeWindow(p.lookalike) ? { lookalike: lookalikeWindow(p.lookalike) } : {}),
      ...(p.label ? { label: p.label } : {}),
      ...(smart ? { smart } : {}),
    },
    facts,
  );
  return { report, facts, text: renderPreflight(report, p.label ? { label: p.label } : {}) };
}

/** The open classic proposals of a treasury as slot chunks, with the account's current sequence number. */
export async function openSlots(
  ctx: Ctx,
  treasury: string,
): Promise<{ readonly chunks: SlotChunk[]; readonly accountSequence: bigint }> {
  const account = await loadClassicAccount(ctx.horizon(), treasury);
  const chunks: SlotChunk[] = [];
  const list = await ctx.client(false).list(treasury, { status: "open", limit: 50 });
  for (const item of list.items) {
    const view = await ctx.client(false).get(item.id);
    if (view.unchanged) continue;
    const p = view.view.proposal;
    if (p.kind !== "classic") continue;
    for (const c of p.chunks) {
      if (!isClassicChunk(c.signable)) continue;
      chunks.push({
        proposal: p.id,
        chunk: c.index + 1,
        sequence: BigInt(c.signable.sequence),
        maxTime: c.signable.maxTime,
        state: c.state,
      });
    }
  }
  return { chunks, accountSequence: BigInt(account.sequence) };
}

/** The payments of a proposal that have not run yet, as payee lines, with the destinations its transactions create. */
export function openPayments(p: Proposal): { lines: PayeeLine[]; creates: Set<string> } {
  const lines: PayeeLine[] = [];
  const creates = new Set<string>();
  for (const x of proposalPayments(p)) {
    if (p.chunks[x.chunk]?.state === "executed") continue;
    if (x.createsAccount) creates.add(x.to);
    lines.push({
      line: lines.length + 1,
      to: x.to,
      amount: formatAmount(x.units, x.asset.kind === "contract" ? 7 : 7),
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
