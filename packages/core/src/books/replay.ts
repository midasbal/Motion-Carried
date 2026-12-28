import type { HorizonEffect, HorizonTransaction } from "./effects.js";
import type { RpcEvent } from "./events.js";
import type { HorizonAccountBalance, JsonGet, JsonRpc } from "./read.js";
import { NotFound } from "./read.js";

/** A recording of what Horizon and the RPC said about some accounts, for tests that run offline. */
export interface ChainRecording {
  readonly tip: { readonly latest: number; readonly elder: number };
  readonly accounts: Readonly<
    Record<
      string,
      {
        readonly effects: readonly HorizonEffect[];
        readonly transactions: readonly HorizonTransaction[];
        readonly balances: readonly HorizonAccountBalance[];
        readonly last_modified_ledger: number;
        readonly events: readonly RpcEvent[];
      }
    >
  >;
  /**
   * Operations that Horizon only names when asked for by id: an offer of an account filled by someone
   * else's payment. Every other operation of an account is derived from its effects and transactions.
   */
  readonly operations: Readonly<
    Record<
      string,
      {
        readonly transaction_hash: string;
        readonly from?: string;
        readonly to?: string;
        readonly to_muxed_id?: string;
      }
    >
  >;
}

const order = (token: string): [bigint, bigint] => {
  const [a = "0", b = "0"] = token.split("-");
  return [BigInt(a), BigInt(b)];
};
const after = (token: string, cursor: string): boolean => {
  const [a, b] = order(token);
  const [c, d] = order(cursor);
  return a > c || (a === c && b > d);
};

/**
 * The account's own operations listing as Horizon would give it: one record per operation the
 * account has an effect in, with its transaction hash, except those only named by id.
 */
function operationsListed(
  rec: ChainRecording,
  acct: ChainRecording["accounts"][string],
): {
  paging_token: string;
  transaction_hash: string;
  from?: string;
  to?: string;
  to_muxed_id?: string;
}[] {
  const hashOfTx = new Map(
    acct.transactions.map((t) => [(BigInt(t.paging_token) & ~0xfffn).toString(), t.hash]),
  );
  const out = new Map<
    string,
    { paging_token: string; transaction_hash: string; from?: string; to?: string }
  >();
  for (const e of acct.effects) {
    const op = BigInt(e.paging_token.split("-")[0] ?? "0");
    const token = op.toString();
    const hash = hashOfTx.get((op & ~0xfffn).toString());
    const named = rec.operations[token];
    // An operation that names the other side of its transfer is listed with it; one that carries
    // only a transaction hash is an operation Horizon would name only by id.
    const sides = named && (named.from !== undefined || named.to !== undefined) ? named : undefined;
    if (hash && (!named || sides)) {
      out.set(token, {
        paging_token: token,
        transaction_hash: hash,
        ...(sides?.from !== undefined ? { from: sides.from } : {}),
        ...(sides?.to !== undefined ? { to: sides.to } : {}),
        ...(sides?.to_muxed_id !== undefined ? { to_muxed_id: sides.to_muxed_id } : {}),
      });
    }
  }
  return [...out.values()].sort((a, b) =>
    BigInt(a.paging_token) < BigInt(b.paging_token) ? -1 : 1,
  );
}

/** Horizon answering from a recording: paging by cursor, as the real one does. */
export function replayHorizon(rec: ChainRecording, tip = rec.tip.latest): JsonGet {
  return {
    url: "replay://horizon",
    async get<T>(path: string): Promise<T> {
      const url = new URL(path, "http://h.invalid");
      const p = url.pathname.replace(/\/+$/, "");
      if (p === "") {
        return { history_latest_ledger: tip, history_elder_ledger: rec.tip.elder } as T;
      }
      const m = /^\/accounts\/([^/]+)(?:\/(effects|transactions|operations))?$/.exec(p);
      if (m) {
        const acct = rec.accounts[m[1] ?? ""];
        if (!acct) throw new NotFound(path);
        if (!m[2]) {
          return { balances: acct.balances, last_modified_ledger: acct.last_modified_ledger } as T;
        }
        const cursor = url.searchParams.get("cursor");
        const limit = Number(url.searchParams.get("limit") ?? 10);
        const all: { paging_token: string }[] =
          m[2] === "operations"
            ? operationsListed(rec, acct)
            : [...(m[2] === "effects" ? acct.effects : acct.transactions)];
        const rest = cursor ? all.filter((r) => after(r.paging_token, cursor)) : all;
        return { _embedded: { records: rest.slice(0, limit) } } as T;
      }
      const tx = /^\/transactions\/([0-9a-f]{64})$/.exec(p);
      if (tx) {
        for (const acct of Object.values(rec.accounts)) {
          const hit = acct.transactions.find((t) => t.hash === tx[1]);
          if (hit) return hit as T;
        }
        throw new NotFound(path);
      }
      const op = /^\/operations\/(\d+)$/.exec(p);
      if (op) {
        const hit = rec.operations[op[1] ?? ""];
        if (!hit) throw new NotFound(path);
        return hit as T;
      }
      throw new NotFound(path);
    },
  };
}

/** The RPC answering `getHealth` and `getEvents` from a recording, filtered by topic position. */
export function replayRpc(
  events: readonly RpcEvent[],
  health: { latestLedger: number; oldestLedger: number },
  pageSize = 200,
): JsonRpc {
  return {
    url: "replay://rpc",
    async call<T>(method: string, params?: unknown): Promise<T> {
      if (method === "getHealth") return { status: "healthy", ...health } as T;
      if (method === "getEvents") {
        const p = params as {
          startLedger?: number;
          pagination?: { cursor?: string; limit?: number };
        };
        const limit = Math.min(p.pagination?.limit ?? pageSize, pageSize);
        const cursor = p.pagination?.cursor;
        const start = p.startLedger ?? 0;
        const rest = events
          .filter(
            (e) =>
              e.ledger >= start && (!cursor || after(e.id, cursor.replace(/-4294967295$/, ""))),
          )
          .sort((a, b) => (a.id < b.id ? -1 : 1));
        const page = rest.slice(0, limit);
        const last = page[page.length - 1];
        const next =
          rest.length > limit && last
            ? last.id
            : `${(BigInt(health.latestLedger) << 32n).toString().padStart(19, "0")}-4294967295`;
        return { events: page, cursor: next, latestLedger: health.latestLedger } as T;
      }
      throw new Error(`replay RPC does not answer ${method}`);
    },
  };
}
