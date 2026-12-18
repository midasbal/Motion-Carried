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

const TRANSIENT =
  /fetch failed|ECONN|ETIMEDOUT|EAI_AGAIN|socket|network|timeout|\b50[0-9]\b|\b429\b/i;

async function retried<T>(fn: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let i = 0; i < 4; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      const text = e instanceof Error ? `${e.message} ${String(e.cause ?? "")}` : String(e);
      if (!TRANSIENT.test(text)) throw e;
      await new Promise((r) => setTimeout(r, 400 * (i + 1)));
    }
  }
  throw last;
}

export function jsonRpc(url: string): JsonRpc {
  return {
    url,
    call: (method, params) =>
      retried(async () => {
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
        if (!res.ok) throw new Error(`The RPC answered ${res.status}`);
        const body = (await res.json()) as { result?: unknown; error?: { message?: string } };
        if (body.error) throw new Error(`RPC ${method}: ${body.error.message ?? "refused"}`);
        return body.result as never;
      }),
  };
}

export function jsonGet(url: string): JsonGet {
  const base = url.replace(/\/+$/, "");
  return {
    url: base,
    get: (path) =>
      retried(async () => {
        const res = await fetch(`${base}${path}`, { headers: { accept: "application/json" } });
        if (res.status === 404) throw new NotFound(path);
        if (!res.ok) throw new Error(`Horizon answered ${res.status} for ${path}`);
        return (await res.json()) as never;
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
  /** Events the RPC returned that the books did not read as a balance change, by name. */
  readonly ignored: number;
  readonly oldestLedger: number;
  readonly latestLedger: number;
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
): Promise<{ events: RpcEvent[]; cursor: string; latestLedger: number }> {
  let last: unknown;
  for (let attempt = 0; attempt < 6; attempt++) {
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

/**
 * Read every event that names the treasury from `from` to the RPC's latest ledger. A start before
 * the RPC's oldest ledger leaves a gap that is reported, never filled in. The scan follows the
 * RPC's cursor until it has passed the latest ledger, because one request only looks at part of a
 * wide range and answers with no events and a cursor when that part held none.
 */
export async function scanTreasuryEvents(
  rpc: JsonRpc,
  treasury: string,
  passphrase: string,
  from: number,
  opts: { readonly maxPages?: number } = {},
): Promise<EventScan> {
  const health = await rpc.call<RpcHealth>("getHealth");
  const gaps: CoverageGap[] = [];
  let start = from;
  if (from < health.oldestLedger) {
    gaps.push({
      from,
      to: health.oldestLedger - 1,
      reason: `older than the RPC keeps (it holds ledgers ${health.oldestLedger} to ${health.latestLedger})`,
    });
    start = health.oldestLedger;
  }
  const movements: Movement[] = [];
  let ignored = 0;
  const filters = treasuryFilters(treasury);
  let latest = health.latestLedger;
  let target = health.latestLedger;
  if (start > target) {
    return {
      movements,
      throughLedger: from - 1,
      gaps,
      ignored,
      oldestLedger: health.oldestLedger,
      latestLedger: latest,
    };
  }
  let cursor: string | undefined;
  const seen = new Set<string>();
  for (let page = 0; page < (opts.maxPages ?? MAX_PAGES); page++) {
    const params = (): unknown =>
      cursor
        ? { filters, pagination: { cursor, limit: PAGE } }
        : { startLedger: start, filters, pagination: { limit: PAGE } };
    const res = await getEventsPatiently(rpc, params, (a) => {
      if (page === 0) start = Math.max(start, a);
    });
    if (page === 0) target = res.latestLedger;
    latest = res.latestLedger;
    for (const ev of res.events) {
      if (seen.has(ev.id)) continue;
      seen.add(ev.id);
      const got = movementsOfEvent(ev, treasury, passphrase);
      if (got.length === 0) ignored += 1;
      movements.push(...got);
    }
    const reached = res.cursor ? ledgerOfCursor(res.cursor) : target;
    if (res.events.length < PAGE && reached >= target) break;
    if (!res.cursor || res.cursor === cursor) break;
    cursor = res.cursor;
  }
  return {
    movements,
    throughLedger: target,
    gaps,
    ignored,
    oldestLedger: health.oldestLedger,
    latestLedger: latest,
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
    return typeof value === "number" ? value : undefined;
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
        source: rpc.url,
        error: "not a token contract",
      });
      continue;
    }
    try {
      const r = await readTokenBalance(rpc, passphrase, token, treasury);
      balances.push({ asset, balance: r.balance.toString(), ledger: r.ledger, source: rpc.url });
      if (asset.startsWith("contract:")) {
        const d = await readTokenDecimals(rpc, passphrase, token);
        if (d !== undefined) decimals[asset] = d;
      }
    } catch (e) {
      balances.push({
        asset,
        balance: "0",
        ledger: 0,
        source: rpc.url,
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
        source: h.url,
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

export interface ClassicScan {
  readonly movements: Movement[];
  readonly cursors: ClassicCursors;
  readonly throughLedger: number;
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

async function pages<T extends { paging_token: string }>(
  h: JsonGet,
  path: string,
  cursor: string | undefined,
  each: (r: T) => boolean,
): Promise<string | undefined> {
  let at = cursor;
  for (let i = 0; i < MAX_PAGES; i++) {
    const q = `${path}${path.includes("?") ? "&" : "?"}order=asc&limit=${LIMIT}${at ? `&cursor=${encodeURIComponent(at)}` : ""}`;
    const page = await h.get<HorizonPage<T>>(q);
    const records = page._embedded.records;
    for (const r of records) {
      if (!each(r)) return at;
      at = r.paging_token;
    }
    if (records.length < LIMIT) return at;
  }
  return at;
}

interface HorizonOperation {
  readonly type?: string;
  readonly from?: string;
  readonly to?: string;
  readonly funder?: string;
  readonly account?: string;
  readonly into?: string;
}

/**
 * Horizon's effects say that money moved, not with whom. For every incoming and outgoing transfer
 * the operation names the other party (the sender of a payment, the funder of a new account, the
 * destination), which the statement shows and the look-alike guard needs. Best effort: an
 * operation that cannot be read leaves the line without a counterparty, never without its amount.
 */
async function withCounterparties(
  h: JsonGet,
  account: string,
  movements: readonly Movement[],
): Promise<Movement[]> {
  const wanted = movements.filter(
    (m) => m.source === "effects" && m.kind === "transfer" && m.counterparty === undefined,
  );
  const ops = [...new Set(wanted.map((m) => BigInt(m.id.split("-")[0] ?? "0").toString()))];
  const cache = new Map<string, HorizonOperation | undefined>();
  for (let i = 0; i < ops.length; i += 5) {
    await Promise.all(
      ops.slice(i, i + 5).map(async (id) => {
        try {
          cache.set(id, await h.get<HorizonOperation>(`/operations/${id}`));
        } catch {
          cache.set(id, undefined);
        }
      }),
    );
  }
  return movements.map((m) => {
    if (!(m.source === "effects" && m.kind === "transfer" && m.counterparty === undefined))
      return m;
    const op = cache.get(BigInt(m.id.split("-")[0] ?? "0").toString());
    if (!op) return m;
    const other =
      m.delta > 0n
        ? (op.from ?? op.funder ?? (op.type === "account_merge" ? op.account : undefined))
        : (op.to ?? op.account ?? op.into);
    return other && other !== account ? { ...m, counterparty: other } : m;
  });
}

/**
 * Read an account's balance changes from Horizon's full history: the effects (what moved) and the
 * transactions it paid fees for (what it cost), up to the ledger Horizon had ingested when the
 * read began. Resumes from the cursors of an earlier scan. The transaction hash of every effect is
 * found, because a statement links a line to a proposal by it.
 */
export async function scanClassicAccount(
  h: JsonGet,
  account: string,
  prior: ClassicCursors = {},
): Promise<ClassicScan> {
  const tip = await horizonTip(h);
  const movements: Movement[] = [];
  const notes: EffectNotes = { unknown: [] };
  const hashOf = new Map<string, string>(); // tx toid -> hash
  const txs: HorizonTransaction[] = [];
  const txCursor = await pages<HorizonTransaction & { paging_token: string }>(
    h,
    `/accounts/${account}/transactions?include_failed=true`,
    prior.transactions,
    (t) => {
      if (t.ledger > tip.latest) return false;
      txs.push(t);
      hashOf.set(txToidOf(BigInt(t.paging_token)).toString(), t.hash);
      const fee = feeMovement(t, account);
      if (fee) movements.push(fee);
      return true;
    },
  );
  const effects: HorizonEffect[] = [];
  let startsAtCreation: boolean | undefined;
  const effCursor = await pages<HorizonEffect>(
    h,
    `/accounts/${account}/effects`,
    prior.effects,
    (e) => {
      if (ledgerOfToid(toidOf(e.paging_token)) > tip.latest) return false;
      if (startsAtCreation === undefined && prior.effects === undefined) {
        startsAtCreation = e.type === "account_created";
      }
      effects.push(e);
      return true;
    },
  );
  // Group by operation so a path payment's debit and trades are read together.
  const byTx = new Map<string, HorizonEffect[]>();
  for (const e of effects) {
    const key = txToidOf(toidOf(e.paging_token)).toString();
    const list = byTx.get(key);
    if (list) list.push(e);
    else byTx.set(key, [e]);
  }
  for (const [txToid, list] of byTx) {
    let hash = hashOf.get(txToid);
    if (!hash) {
      // The account was in this transaction only through an effect (an offer it owned was
      // filled): its own transaction list does not name the transaction, the operation does.
      const first = list[0];
      const opId = first ? toidOf(first.paging_token).toString() : txToid;
      const op = await h.get<{ transaction_hash: string }>(`/operations/${opId}`);
      hash = op.transaction_hash;
      hashOf.set(txToid, hash);
    }
    movements.push(...movementsOfEffects(list, account, hash, notes));
  }
  const named = await withCounterparties(h, account, movements);
  const gaps: CoverageGap[] = [];
  if (startsAtCreation === false) {
    gaps.push({
      from: 0,
      to: ledgerOfToid(toidOf(effects[0]?.paging_token ?? "0")) - 1,
      reason: `Horizon's history for this account does not begin with its creation (it keeps ledgers from ${tip.elder})`,
    });
  }
  return {
    movements: named,
    cursors: {
      ...(effCursor ? { effects: effCursor } : {}),
      ...(txCursor ? { transactions: txCursor } : {}),
    },
    throughLedger: tip.latest,
    gaps,
    unknownEffects: notes.unknown,
    authority: authorityEventsOf(effects),
    elderLedger: tip.elder,
    startsAtCreation,
  };
}
