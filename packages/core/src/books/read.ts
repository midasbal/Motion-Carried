import {
  Account,
  Address,
  Contract,
  Networks,
  StrKey,
  scValToNative,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { fromBase64 } from "../bytes.js";
import { mapLimit } from "../concurrency.js";
import { isTransient } from "../network.js";
import {
  type EffectNotes,
  feeMovement,
  type HorizonEffect,
  type HorizonTransaction,
  ledgerOfToid,
  movementsOfEffects,
  toidOf,
  txToidOf,
} from "./effects.js";
import { movementsOfEvent, type RpcEvent } from "./events.js";
import { type AuthorityEvent, authorityEventsOf } from "./provenance.js";
import type { ChainBalance } from "./statement.js";
import { type AssetKey, type CoverageGap, type Movement, sacContractOf } from "./types.js";

/**
 * What a statement or a pack says about the node it read: its host and nothing else. A node's full
 * address can carry a key in its path or query, and a statement is published, so only the host is kept.
 */
export function nodeHost(url: string): string {
  try {
    const u = new URL(url);
    return u.host === "" ? "the node" : u.host;
  } catch {
    return "the node";
  }
}

/** A JSON-RPC endpoint: the books only need `call`. */
export interface JsonRpc {
  readonly url: string;
  call<T = unknown>(method: string, params?: unknown): Promise<T>;
}

/** A Horizon endpoint: the books only need `get`. */
export interface JsonGet {
  readonly url: string;
  get<T = unknown>(path: string): Promise<T>;
}

/** The longest one request may take. A hung endpoint must not hold a book "in flight" for minutes. */
export const REQUEST_TIMEOUT_MS = 20_000;

/**
 * The largest answer one read takes, in bytes. A page of events or a ledger entry is far smaller;
 * a node (or something answering in its place) that sends more is not read on, so one answer cannot
 * fill the memory of whoever asked.
 */
export const MAX_ANSWER_BYTES = 32 * 1024 * 1024;

/** The body as JSON, stopping with a plain error as soon as it is larger than the cap. */
async function jsonCapped(res: Response, what: string, maxBytes: number): Promise<unknown> {
  const tooLarge = (): Error =>
    new Error(
      `${what} answered with more than ${Math.round(maxBytes / (1024 * 1024))} MiB, so it was not read.`,
    );
  if (Number(res.headers.get("content-length") ?? 0) > maxBytes) {
    await res.body?.cancel();
    throw tooLarge();
  }
  if (!res.body) return JSON.parse(await res.text());
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return JSON.parse(text + decoder.decode());
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw tooLarge();
    }
    text += decoder.decode(value, { stream: true });
  }
}

async function retried<T>(fn: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let i = 0; i < 4; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (!isTransient(e)) throw e;
      await new Promise((r) => setTimeout(r, 400 * (i + 1)));
    }
  }
  throw last;
}

export function jsonRpc(
  url: string,
  timeoutMs = REQUEST_TIMEOUT_MS,
  maxBytes = MAX_ANSWER_BYTES,
): JsonRpc {
  return {
    url,
    call: (method, params) =>
      retried(async () => {
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) throw new Error(`The RPC answered ${res.status}`);
        const body = (await jsonCapped(res, "The RPC", maxBytes)) as {
          result?: unknown;
          error?: { message?: string };
        };
        if (body.error) throw new Error(`RPC ${method}: ${body.error.message ?? "refused"}`);
        return body.result as never;
      }),
  };
}

export function jsonGet(
  url: string,
  timeoutMs = REQUEST_TIMEOUT_MS,
  maxBytes = MAX_ANSWER_BYTES,
): JsonGet {
  const base = url.replace(/\/+$/, "");
  return {
    url: base,
    get: (path) =>
      retried(async () => {
        const res = await fetch(`${base}${path}`, {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.status === 404) throw new NotFound(path);
        if (!res.ok) throw new Error(`Horizon answered ${res.status} for ${path}`);
        return (await jsonCapped(res, "Horizon", maxBytes)) as never;
      }),
  };
}

export class NotFound extends Error {
  constructor(path: string) {
    super(`Not found: ${path}`);
    this.name = "NotFound";
  }
}

// ------------------------------------------------------------------ smart treasuries: events

interface RpcHealth {
  readonly latestLedger: number;
  readonly oldestLedger: number;
  readonly ledgerRetentionWindow?: number;
}

export interface EventScan {
  readonly movements: Movement[];
  /** Last ledger scanned completely. Equal to `from - 1` when there was nothing to scan. */
  readonly throughLedger: number;
  readonly gaps: CoverageGap[];
  readonly oldestLedger: number;
  readonly latestLedger: number;
  /** Pages of events the read fetched (absent when it fetched none). */
  readonly pagesRead?: number;
}

const ledgerOfCursor = (cursor: string): number => ledgerOfToid(toidOf(cursor));

/** The two filters that find every event naming an address in the first or the second place. */
export function treasuryFilters(treasury: string): unknown[] {
  const addr = new Address(treasury).toScVal().toXDR("base64");
  return [
    { type: "contract", topics: [["*", addr, "**"]] },
    { type: "contract", topics: [["*", "*", addr, "**"]] },
  ];
}

/**
 * One getEvents call that waits out two things a public RPC does: it refuses a request that scans too
 * much at once (try again, shortly), and its oldest ledger moves forward while a scan is running
 * (the start is moved up to the new oldest, and the reported gap already covers what was lost).
 */
async function getEventsPatiently(
  rpc: JsonRpc,
  params: () => unknown,
  moved: (oldest: number) => void,
  attempts = 6,
): Promise<{ events: RpcEvent[]; cursor: string; latestLedger: number }> {
  let last: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await rpc.call("getEvents", params());
    } catch (e) {
      last = e;
      const text = e instanceof Error ? e.message : String(e);
      const range = /startLedger must be within the ledger range: (\d+) - (\d+)/.exec(text);
      if (range) {
        moved(Number(range[1]));
        continue;
      }
      if (!/processing limit|-32001/.test(text)) throw e;
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    }
  }
  throw last;
}

const PAGE = 200;
const MAX_PAGES = 2000;

/** What bounds one read. A read that runs out of any of these stops cleanly at the last ledger it covered fully. */
export interface ScanBudget {
  /** Most pages one read may fetch. */
  readonly maxPages?: number;
  /** Wall-clock time (ms since the epoch) after which the read stops. */
  readonly deadline?: number;
  /** Stop once at least this many movements are in hand (the book's room), at a ledger boundary. */
  readonly room?: number;
  /** Read only the events that name the treasury as the sender (its payments out), not what others send it. */
  readonly outgoingOnly?: boolean;
  /** Stop at this ledger (inclusive) instead of the RPC's latest: a read of one window of the history. */
  readonly to?: number;
  /**
   * How many times one request is tried when the node says it is asked too much at once (default 6,
   * with growing pauses). A caller that answers by asking for less passes 1 and does that itself.
   */
  readonly attempts?: number;
}

/**
 * Read every event that names the treasury from `from` to the RPC's latest ledger, or as far as the
 * budget allows. A start before the RPC's oldest ledger leaves a gap that is reported, never filled
 * in; so does an oldest ledger that moves forward during the read. The scan follows the RPC's
 * cursor until it has passed the latest ledger, because one request only looks at part of a wide
 * range and answers with no events and a cursor when that part held none. A read that stops early
 * says so by `throughLedger`: it is the last ledger covered completely, and movements after it are
 * left out (the next read starts there), so a truncated read never claims more than it saw.
 */
export async function scanTreasuryEvents(
  rpc: JsonRpc,
  treasury: string,
  passphrase: string,
  from: number,
  opts: ScanBudget = {},
): Promise<EventScan> {
  const health = await rpc.call<RpcHealth>("getHealth");
  const gaps: CoverageGap[] = [];
  let start = from;
  const kept = (oldest: number): string =>
    `older than the RPC keeps (it holds ledgers ${oldest} to ${health.latestLedger})`;
  if (from < health.oldestLedger) {
    gaps.push({ from, to: health.oldestLedger - 1, reason: kept(health.oldestLedger) });
    start = health.oldestLedger;
  }
  let movements: Movement[] = [];
  const filters = opts.outgoingOnly
    ? treasuryFilters(treasury).slice(0, 1)
    : treasuryFilters(treasury);
  let latest = health.latestLedger;
  const ceiling = opts.to ?? Number.POSITIVE_INFINITY;
  let target = Math.min(health.latestLedger, ceiling);
  if (start > target) {
    return {
      movements,
      throughLedger: from - 1,
      gaps,
      oldestLedger: health.oldestLedger,
      latestLedger: latest,
    };
  }
  let cursor: string | undefined;
  const seen = new Set<string>();
  const maxPages = opts.maxPages ?? MAX_PAGES;
  let covered = start - 1;
  let complete = false;
  let pagesRead = 0;
  for (let page = 0; page < maxPages; page++) {
    if (opts.deadline !== undefined && Date.now() > opts.deadline) break;
    const params = (): unknown =>
      cursor
        ? { filters, pagination: { cursor, limit: PAGE } }
        : {
            startLedger: start,
            ...(opts.to !== undefined && opts.to < health.latestLedger
              ? { endLedger: opts.to + 1 }
              : {}),
            filters,
            pagination: { limit: PAGE },
          };
    const res = await getEventsPatiently(
      rpc,
      params,
      (oldest) => {
        // The RPC's oldest ledger moved past where this read is: what fell off is a gap, and the read
        // goes on from the new oldest ledger.
        const at = cursor ? ledgerOfCursor(cursor) : start;
        if (oldest > at) {
          gaps.push({ from: at, to: oldest - 1, reason: kept(oldest) });
          start = Math.max(start, oldest);
          cursor = undefined;
          covered = Math.max(covered, oldest - 1);
        }
      },
      opts.attempts,
    );
    if (page === 0) target = Math.min(res.latestLedger, ceiling);
    latest = res.latestLedger;
    pagesRead = page + 1;
    for (const ev of res.events) {
      if (seen.has(ev.id)) continue;
      seen.add(ev.id);
      movements.push(
        ...movementsOfEvent(ev, treasury, passphrase).filter((m) => m.ledger <= ceiling),
      );
    }
    const reached = res.cursor ? ledgerOfCursor(res.cursor) : target;
    if (res.events.length < PAGE && reached >= target) {
      complete = true;
      break;
    }
    // A cursor that does not move while the target is still ahead is a node that stopped answering
    // usefully. Calling that "complete" would claim ledgers nobody read.
    if (!res.cursor || res.cursor === cursor) {
      throw new Error(
        `The RPC stopped advancing at ledger ${cursor ? ledgerOfCursor(cursor) : start} while the chain is at ${target}. Try again, or use another RPC.`,
      );
    }
    cursor = res.cursor;
    covered = Math.max(covered, reached - 1);
    if (opts.room !== undefined && movements.length >= opts.room) break;
  }
  // Keep only what lies within the ledgers covered completely: after a budget stop that is what the
  // pages reached, and after a complete read it is the target, because the chain moves on while the
  // pages are read and an event past the target would be read again by the next sync. Folded into
  // a row now (dust is folded per sender and day), it would be counted a second time or in part.
  const through = complete ? target : Math.max(from - 1, covered);
  movements = movements.filter((m) => m.ledger <= through);
  return {
    movements,
    throughLedger: through,
    gaps,
    oldestLedger: health.oldestLedger,
    latestLedger: latest,
    pagesRead,
  };
}

// ------------------------------------------------------------------ smart treasuries: balances

/** An account that exists, used only as the source of read-only simulations. */
export const READ_SOURCES: Record<string, string> = {
  [Networks.TESTNET]: "GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR",
  [Networks.PUBLIC]: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
};

export interface TokenRead {
  readonly balance: bigint;
  readonly ledger: number;
}

/** Call a read-only contract function by simulation and return its result with the ledger read at. */
async function simulateRead(
  rpc: JsonRpc,
  passphrase: string,
  contract: string,
  fn: string,
  args: xdr.ScVal[],
): Promise<{ value: unknown; ledger: number }> {
  const source = READ_SOURCES[passphrase];
  if (!source) throw new Error("No account is known to read through on this network.");
  const tx = new TransactionBuilder(new Account(source, "0"), {
    fee: "100",
    networkPassphrase: passphrase,
  })
    .addOperation(new Contract(contract).call(fn, ...args))
    .setTimeout(30)
    .build();
  const res = await rpc.call<{
    results?: { xdr: string }[];
    error?: string;
    latestLedger: number;
  }>("simulateTransaction", { transaction: tx.toXDR() });
  if (res.error) throw new Error(res.error.split("\n")[0] ?? "the call failed");
  const first = res.results?.[0]?.xdr;
  if (!first) throw new Error("the call returned nothing");
  return { value: scValToNative(xdr.ScVal.fromXDR(fromBase64(first))), ledger: res.latestLedger };
}

/** `balance(holder)` of a token contract, read by simulation at the RPC's latest ledger. */
export async function readTokenBalance(
  rpc: JsonRpc,
  passphrase: string,
  token: string,
  holder: string,
): Promise<TokenRead> {
  const { value, ledger } = await simulateRead(rpc, passphrase, token, "balance", [
    new Address(holder).toScVal(),
  ]);
  if (typeof value !== "bigint") throw new Error("balance did not return a number");
  return { balance: value, ledger };
}

export async function readTokenDecimals(
  rpc: JsonRpc,
  passphrase: string,
  token: string,
): Promise<number | undefined> {
  try {
    const { value } = await simulateRead(rpc, passphrase, token, "decimals", []);
    // Only a count of places counts: a whole number from 0 to 38, never text, a flag or a negative.
    return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 38
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

/** The token contract that holds an asset: its own Stellar Asset Contract, or the contract named. */
export const contractOfAsset = (asset: AssetKey, passphrase: string): string | undefined =>
  asset.startsWith("contract:") ? asset.slice(9) : sacContractOf(asset, passphrase);

/**
 * Read the treasury's balance of each asset from the chain, each at the ledger its read answered
 * at. A read that fails is returned with the reason, never as a zero.
 */
export async function readSmartBalances(
  rpc: JsonRpc,
  passphrase: string,
  treasury: string,
  assets: readonly AssetKey[],
): Promise<{ balances: ChainBalance[]; decimals: Record<AssetKey, number> }> {
  const balances: ChainBalance[] = [];
  const decimals: Record<AssetKey, number> = {};
  for (const asset of assets) {
    const token = contractOfAsset(asset, passphrase);
    if (!token || !StrKey.isValidContract(token)) {
      balances.push({
        asset,
        balance: "0",
        ledger: 0,
        source: nodeHost(rpc.url),
        error: "not a token contract",
      });
      continue;
    }
    try {
      const r = await readTokenBalance(rpc, passphrase, token, treasury);
      balances.push({
        asset,
        balance: r.balance.toString(),
        ledger: r.ledger,
        source: nodeHost(rpc.url),
      });
      if (asset.startsWith("contract:")) {
        const d = await readTokenDecimals(rpc, passphrase, token);
        if (d !== undefined) decimals[asset] = d;
      }
    } catch (e) {
      balances.push({
        asset,
        balance: "0",
        ledger: 0,
        source: nodeHost(rpc.url),
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
  return { balances, decimals };
}

// ------------------------------------------------------------------ classic treasuries: Horizon

interface HorizonPage<T> {
  readonly _embedded: { readonly records: T[] };
}

interface HorizonRoot {
  readonly history_latest_ledger: number;
  readonly history_elder_ledger: number;
}

export interface HorizonAccountBalance {
  readonly asset_type: string;
  readonly asset_code?: string;
  readonly asset_issuer?: string;
  readonly liquidity_pool_id?: string;
  readonly balance: string;
  readonly last_modified_ledger?: number;
}

interface HorizonAccount {
  readonly balances: HorizonAccountBalance[];
  readonly last_modified_ledger: number;
}

const balanceKey = (b: HorizonAccountBalance): AssetKey =>
  b.asset_type === "native"
    ? "native"
    : b.asset_type === "liquidity_pool_shares"
      ? `pool:${b.liquidity_pool_id}`
      : `${b.asset_code}:${b.asset_issuer}`;

const units = (s: string): bigint => BigInt(s.replace(".", ""));

export interface HorizonTip {
  readonly latest: number;
  readonly elder: number;
}

export async function horizonTip(h: JsonGet): Promise<HorizonTip> {
  const root = await h.get<HorizonRoot>("/");
  return { latest: root.history_latest_ledger, elder: root.history_elder_ledger };
}

/**
 * The account's balances as Horizon reports them, at a ledger that is named. The ledger is the one
 * Horizon had ingested just before the read, accepted only when no balance changed after it (so
 * the numbers are the balances at that ledger); otherwise the read is repeated.
 */
export async function readClassicBalances(
  h: JsonGet,
  account: string,
): Promise<{ balances: ChainBalance[]; ledger: number }> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const tip = await horizonTip(h);
    const acct = await h.get<HorizonAccount>(`/accounts/${account}`);
    const newest = Math.max(
      acct.last_modified_ledger,
      ...acct.balances.map((b) => b.last_modified_ledger ?? 0),
    );
    if (newest > tip.latest) continue;
    return {
      ledger: tip.latest,
      balances: acct.balances.map((b) => ({
        asset: balanceKey(b),
        balance: units(b.balance).toString(),
        ledger: tip.latest,
        source: nodeHost(h.url),
        stableSince:
          b.asset_type === "native"
            ? acct.last_modified_ledger
            : (b.last_modified_ledger ?? acct.last_modified_ledger),
      })),
    };
  }
  throw new Error("The account kept changing while it was read. Try again in a moment.");
}

export interface ClassicCursors {
  readonly effects?: string;
  readonly transactions?: string;
}

/** What bounds one classic read (see ScanBudget). */
export interface ClassicBudget {
  readonly maxPages?: number;
  readonly deadline?: number;
  /** Most operations looked up to name the other side of a transfer. */
  readonly maxLookups?: number;
  /** Where the book already stood, so an early stop never reports less than that. */
  readonly priorThrough?: number;
}

export interface ClassicScan {
  readonly movements: Movement[];
  readonly cursors: ClassicCursors;
  readonly throughLedger: number;
  /** False when the budget stopped the read before the end of Horizon's listings; the next read resumes. */
  readonly complete: boolean;
  readonly gaps: CoverageGap[];
  /** Effects of a kind the books do not understand, which touch this account. */
  readonly unknownEffects: string[];
  /** Changes of who may sign for the account, for recovering approvers at any past moment. */
  readonly authority: AuthorityEvent[];
  readonly elderLedger: number;
  /** The first effect was not the account's creation: older history is not covered. */
  readonly startsAtCreation: boolean | undefined;
}

const LIMIT = 200;
/** Operations looked up one by one in a read: only those the account's own listing does not hold. */
const DEFAULT_LOOKUPS = 100;

/**
 * The pages one classic read may spend, shared by everything it reads so a busy account cannot stall
 * the pool. A slice is a share of it: the transaction listing may not take the pages the effects need.
 */
class PageBudget {
  constructor(
    private left: number,
    private readonly deadline: number | undefined,
    private readonly parent?: PageBudget,
  ) {}
  /** Whether another page may be fetched; takes one when it may. */
  take(): boolean {
    if (this.left <= 0) return false;
    if (this.deadline !== undefined && Date.now() > this.deadline) return false;
    if (this.parent && !this.parent.take()) return false;
    this.left -= 1;
    return true;
  }
  /** A share of what is left, drawn from this budget. */
  slice(pages: number): PageBudget {
    return new PageBudget(pages, this.deadline, this);
  }
  /** Whether the time limit has passed. */
  get late(): boolean {
    return this.deadline !== undefined && Date.now() > this.deadline;
  }
}

/** Read a Horizon listing from a cursor. `done` is false when the budget ended it before the end of the listing. */
async function pages<T extends { paging_token: string }>(
  h: JsonGet,
  path: string,
  cursor: string | undefined,
  each: (r: T) => boolean,
  budget: PageBudget,
): Promise<{ cursor: string | undefined; done: boolean }> {
  let at = cursor;
  for (;;) {
    if (!budget.take()) return { cursor: at, done: false };
    const q = `${path}${path.includes("?") ? "&" : "?"}order=asc&limit=${LIMIT}${at ? `&cursor=${encodeURIComponent(at)}` : ""}`;
    const page = await h.get<HorizonPage<T>>(q);
    const records = page._embedded.records;
    for (const r of records) {
      if (!each(r)) return { cursor: at, done: true };
      at = r.paging_token;
    }
    if (records.length < LIMIT) return { cursor: at, done: true };
  }
}

/** An operation as Horizon lists it: which transaction it belongs to and who the other side was. */
interface HorizonOperation {
  readonly paging_token?: string;
  readonly transaction_hash: string;
  readonly type?: string;
  readonly from?: string;
  readonly to?: string;
  /** The id of a muxed destination: a payment to an M address names the account in `to` and the id here. */
  readonly to_muxed_id?: string;
  readonly funder?: string;
  readonly account?: string;
  readonly into?: string;
}

/** The other side of a transfer, from the operation that made it. */
function counterpartyOf(op: HorizonOperation, m: Movement, account: string): string | undefined {
  const other =
    m.delta > 0n
      ? (op.from ?? op.funder ?? (op.type === "account_merge" ? op.account : undefined))
      : (op.to ?? op.account ?? op.into);
  return other && other !== account ? other : undefined;
}

/**
 * Find the operations the effects came from: their transaction hash (a statement links a line to a
 * proposal by it) and the other party of a transfer. The account's own operations listing holds
 * nearly all of them, read in pages from the first one wanted, so a page of effects costs about one
 * page of operations, however many transactions it spans. A transaction the listing does not show
 * (an offer of the account that someone else's payment filled) is looked up by one of its operations,
 * a few at a time and no more than `lookups` in a read.
 *
 * Returns the operations found, and the first operation whose transaction could not be named within
 * the budget (everything from its transaction on is left for the next read).
 */
async function operationsOf(
  h: JsonGet,
  account: string,
  wanted: readonly bigint[],
  known: ReadonlyMap<string, string>,
  budget: PageBudget,
  lookups: number,
): Promise<{ ops: Map<string, HorizonOperation>; stoppedAt?: bigint }> {
  const ops = new Map<string, HorizonOperation>();
  let at = 0;
  while (at < wanted.length && budget.take()) {
    const first = wanted[at] as bigint;
    const page = await h.get<HorizonPage<HorizonOperation & { paging_token: string }>>(
      `/accounts/${account}/operations?order=asc&limit=${LIMIT}&cursor=${first - 1n}`,
    );
    const records = page._embedded.records;
    for (const r of records) ops.set(BigInt(r.paging_token).toString(), r);
    // A short page is the end of the listing: nothing after it is an operation of this account.
    const last =
      records.length < LIMIT
        ? wanted[wanted.length - 1]
        : BigInt(records[records.length - 1]?.paging_token ?? "0");
    while (at < wanted.length && (wanted[at] as bigint) <= (last as bigint)) at += 1;
  }
  const named = new Set([
    ...known.keys(),
    ...[...ops.keys()].map((id) => txToidOf(BigInt(id)).toString()),
  ]);
  // The first operation of each transaction that nothing has named yet, among those the listing passed.
  const unnamed: bigint[] = [];
  for (const id of wanted.slice(0, at)) {
    const tx = txToidOf(id).toString();
    if (named.has(tx)) continue;
    named.add(tx);
    unnamed.push(id);
  }
  const room = unnamed.slice(0, lookups);
  const looked = await mapLimit(room, 5, async (id) => {
    if (budget.late) return undefined;
    try {
      return await h.get<HorizonOperation>(`/operations/${id}`);
    } catch (e) {
      if (e instanceof NotFound) return undefined;
      throw e;
    }
  });
  const stillUnnamed: bigint[] = [];
  room.forEach((id, i) => {
    const op = looked[i];
    if (op) ops.set(id.toString(), op);
    else stillUnnamed.push(id);
  });
  const stopped = [
    ...stillUnnamed,
    ...unnamed.slice(lookups),
    ...(at < wanted.length ? [wanted[at] as bigint] : []),
  ];
  const first = stopped.reduce<bigint | undefined>(
    (m, id) => (m === undefined || id < m ? id : m),
    undefined,
  );
  return { ops, ...(first === undefined ? {} : { stoppedAt: first }) };
}

/**
 * Read an account's balance changes from Horizon's full history: the effects (what moved) and the
 * transactions it paid fees for (what it cost), up to the ledger Horizon had ingested when the
 * read began. Resumes from the cursors of an earlier scan. The transaction hash of every effect is
 * found, because a statement links a line to a proposal by it; an effect whose transaction cannot be
 * named within the budget is left for the next read, never stored without it.
 */
export async function scanClassicAccount(
  h: JsonGet,
  account: string,
  prior: ClassicCursors = {},
  opts: ClassicBudget = {},
): Promise<ClassicScan> {
  const tip = await horizonTip(h);
  const total = opts.maxPages ?? MAX_PAGES;
  const budget = new PageBudget(total, opts.deadline);
  const floor = opts.priorThrough ?? 0;
  let txCovered = floor;
  let effCovered = floor;
  const movements: Movement[] = [];
  const notes: EffectNotes = { unknown: [] };
  const hashOf = new Map<string, string>(); // tx toid -> hash
  // Fees come from the transaction listing; it may take a third of the pages, the effects the rest.
  const txRead = await pages<HorizonTransaction & { paging_token: string }>(
    h,
    `/accounts/${account}/transactions?include_failed=true`,
    prior.transactions,
    (t) => {
      if (t.ledger > tip.latest) return false;
      txCovered = Math.max(txCovered, t.ledger);
      hashOf.set(txToidOf(BigInt(t.paging_token)).toString(), t.hash);
      const fee = feeMovement(t, account);
      if (fee) movements.push(fee);
      return true;
    },
    budget.slice(Math.ceil(total / 3)),
  );
  const txCursor = txRead.cursor;
  let effects: HorizonEffect[] = [];
  let startsAtCreation: boolean | undefined;
  const effRead = await pages<HorizonEffect>(
    h,
    `/accounts/${account}/effects`,
    prior.effects,
    (e) => {
      const at = ledgerOfToid(toidOf(e.paging_token));
      if (at > tip.latest) return false;
      if (startsAtCreation === undefined && prior.effects === undefined) {
        startsAtCreation = e.type === "account_created";
      }
      effCovered = Math.max(effCovered, at);
      effects.push(e);
      return true;
    },
    budget.slice(Math.ceil(total / 3)),
  );
  let effCursor = effRead.cursor;
  let effDone = effRead.done;
  /** Give back the effects from `index` on: the next read resumes just before them. */
  const cutAt = (index: number): void => {
    const first = effects[index];
    if (!first) return;
    effects = effects.slice(0, index);
    effCursor = effects[index - 1]?.paging_token ?? prior.effects;
    effCovered = Math.max(floor, ledgerOfToid(toidOf(first.paging_token)) - 1);
    effDone = false;
  };
  const startOfTx = (token: string): number => {
    const tx = txToidOf(toidOf(token)).toString();
    const at = effects.findIndex((e) => txToidOf(toidOf(e.paging_token)).toString() === tx);
    return at < 0 ? effects.length : at;
  };
  if (!effRead.done) {
    // The budget ended the listing, maybe in the middle of a transaction. Effects of one transaction
    // are read together (a path payment's debit and its trades), so the unfinished one is left for
    // the next read, which resumes just before it.
    const last = effects[effects.length - 1];
    if (last) cutAt(startOfTx(last.paging_token));
  }
  // Name the transaction of every effect, and the other side of every transfer.
  const wanted = [...new Set(effects.map((e) => toidOf(e.paging_token)))].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const found = await operationsOf(
    h,
    account,
    wanted,
    hashOf,
    budget,
    opts.maxLookups ?? DEFAULT_LOOKUPS,
  );
  if (found.stoppedAt !== undefined) {
    const stop = found.stoppedAt;
    cutAt(startOfTx(`${stop}`));
  }
  const hashOfTx = (txToid: string, opToids: readonly string[]): string | undefined => {
    const direct = hashOf.get(txToid);
    if (direct) return direct;
    for (const id of opToids) {
      const op = found.ops.get(id);
      if (op) return op.transaction_hash;
    }
    return undefined;
  };
  // Group by transaction so a path payment's debit and trades are read together.
  const byTx = new Map<string, HorizonEffect[]>();
  for (const e of effects) {
    const key = txToidOf(toidOf(e.paging_token)).toString();
    const list = byTx.get(key);
    if (list) list.push(e);
    else byTx.set(key, [e]);
  }
  for (const [txToid, list] of byTx) {
    const hash = hashOfTx(
      txToid,
      list.map((e) => toidOf(e.paging_token).toString()),
    );
    if (!hash) throw new Error("Horizon did not name the transaction of an effect it listed.");
    for (const m of movementsOfEffects(list, account, hash, notes)) {
      const op = found.ops.get(BigInt(m.id.split("-")[0] ?? "0").toString());
      const other = op && m.kind === "transfer" ? counterpartyOf(op, m, account) : undefined;
      // A payment to a muxed address keeps the id it was sent to, so payments to different ids of one
      // account stay separate payees in the books.
      const mux = other && m.delta < 0n && op?.to_muxed_id ? String(op.to_muxed_id) : undefined;
      movements.push(other ? { ...m, counterparty: other, ...(mux ? { muxedId: mux } : {}) } : m);
    }
  }
  if (!txRead.done) txCovered = Math.max(floor, txCovered - 1);
  const gaps: CoverageGap[] = [];
  if (startsAtCreation === false) {
    gaps.push({
      from: 1,
      to: ledgerOfToid(toidOf(effects[0]?.paging_token ?? "0")) - 1,
      reason: `this account is older than the history Horizon keeps (from ledger ${tip.elder}), so its creation and opening balance are not in it`,
    });
  }
  return {
    movements,
    cursors: {
      ...(effCursor ? { effects: effCursor } : {}),
      ...(txCursor ? { transactions: txCursor } : {}),
    },
    // A read the budget cut short has covered only up to the earlier of its two listings.
    throughLedger:
      txRead.done && effDone
        ? tip.latest
        : Math.min(txRead.done ? tip.latest : txCovered, effDone ? tip.latest : effCovered),
    complete: txRead.done && effDone,
    gaps,
    unknownEffects: notes.unknown,
    authority: authorityEventsOf(effects),
    elderLedger: tip.elder,
    startsAtCreation,
  };
}

/**
 * Whether a classic account's history, as Horizon keeps it, begins with its creation: one read of its
 * first effect. A statement opens at zero only when this holds.
 */
export async function classicStartsAtCreation(h: JsonGet, account: string): Promise<boolean> {
  const page = await h.get<HorizonPage<{ type: string }>>(
    `/accounts/${account}/effects?order=asc&limit=1`,
  );
  return page._embedded.records[0]?.type === "account_created";
}
