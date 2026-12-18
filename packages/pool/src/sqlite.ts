import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import {
  canonicalJson,
  type NetworkName,
  type Proposal,
  type ProposerProof,
} from "@motion-carried/core";
import {
  isOpenStatus,
  type ListPage,
  type ListQuery,
  type OpenCursor,
  type PoolStore,
  StoreConflict,
  type StoredProposal,
  txColumn,
} from "./store.js";

interface Row {
  proposal: string;
  proof: string;
  version: number;
  updated_at: number;
}

const toStored = (r: Row): StoredProposal => ({
  proposal: JSON.parse(r.proposal) as Proposal,
  proof: JSON.parse(r.proof) as ProposerProof,
  version: r.version,
  updatedAt: r.updated_at,
});

/**
 * The local store: one SQLite file (or ":memory:") through Node's built-in node:sqlite, which
 * needs no flag on Node 22.13 or later. Each proposal is one canonical JSON document plus the
 * few columns that are queried.
 */
export class SqliteStore implements PoolStore {
  readonly kind = "sqlite";
  private readonly db: DatabaseSync;
  private readonly cache = new Map<string, StatementSync>();

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("pragma journal_mode = wal");
    this.db.exec("pragma synchronous = normal");
    this.db.exec(`
      create table if not exists proposals (
        id text primary key,
        network text not null,
        treasury text not null,
        creator text not null,
        status text not null,
        open integer not null,
        created_at integer not null,
        updated_at integer not null,
        version integer not null,
        proposal text not null,
        proof text not null
      );
      create index if not exists proposals_by_treasury on proposals (network, treasury, created_at desc, id desc);
      create index if not exists proposals_open on proposals (open, updated_at);
    `);
    const columns = new Set(
      (this.db.prepare("pragma table_info(proposals)").all() as { name: string }[]).map(
        (c) => c.name,
      ),
    );
    if (!columns.has("txs"))
      this.db.exec("alter table proposals add column txs text not null default ''");
    if (!columns.has("approvals"))
      this.db.exec("alter table proposals add column approvals integer not null default 0");
  }

  private stmt(sql: string): StatementSync {
    let s = this.cache.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.cache.set(sql, s);
    }
    return s;
  }

  async get(id: string): Promise<StoredProposal | undefined> {
    const row = this.stmt(
      "select proposal, proof, version, updated_at from proposals where id = ?",
    ).get(id) as Row | undefined;
    return row ? toStored(row) : undefined;
  }

  async put(
    entry: { proposal: Proposal; proof: ProposerProof; updatedAt: number },
    expectedVersion: number | null,
  ): Promise<number> {
    const p = entry.proposal;
    const open = isOpenStatus(p.status) ? 1 : 0;
    const body = canonicalJson(p);
    const proof = canonicalJson(entry.proof);
    if (expectedVersion === null) {
      try {
        this.stmt(
          "insert into proposals (id, network, treasury, creator, status, open, created_at, updated_at, version, proposal, proof, txs, approvals) values (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)",
        ).run(
          p.id,
          p.network,
          p.treasury,
          p.creator,
          p.status,
          open,
          p.createdAt,
          entry.updatedAt,
          body,
          proof,
          txColumn(p),
          p.approvals.length,
        );
      } catch (e) {
        if (/UNIQUE|constraint/i.test(String(e))) throw new StoreConflict();
        throw e;
      }
      return 1;
    }
    const res = this.stmt(
      "update proposals set status = ?, open = ?, updated_at = ?, version = version + 1, proposal = ?, proof = ?, txs = ?, approvals = max(approvals, ?) where id = ? and version = ?",
    ).run(
      p.status,
      open,
      entry.updatedAt,
      body,
      proof,
      txColumn(p),
      p.approvals.length,
      p.id,
      expectedVersion,
    );
    if (Number(res.changes) !== 1) throw new StoreConflict();
    return expectedVersion + 1;
  }

  async list(q: ListQuery): Promise<ListPage> {
    const where = ["network = ?", "treasury = ?"];
    const args: (string | number)[] = [q.network, q.treasury];
    if (q.statuses && q.statuses.length > 0) {
      where.push(`status in (${q.statuses.map(() => "?").join(",")})`);
      args.push(...q.statuses);
    }
    if (q.cursor) {
      where.push("(created_at < ? or (created_at = ? and id < ?))");
      args.push(q.cursor.createdAt, q.cursor.createdAt, q.cursor.id);
    }
    const sql = `select proposal, proof, version, updated_at from proposals where ${where.join(" and ")} order by created_at desc, id desc limit ?`;
    const rows = this.db.prepare(sql).all(...args, q.limit + 1) as unknown as Row[];
    const items = rows.slice(0, q.limit).map(toStored);
    const last = items[items.length - 1];
    return rows.length > q.limit && last
      ? { items, next: { createdAt: last.proposal.createdAt, id: last.proposal.id } }
      : { items };
  }

  async countOpen(network: NetworkName, treasury: string): Promise<number> {
    const r = this.stmt(
      "select count(*) as n from proposals where network = ? and treasury = ? and open = 1",
    ).get(network, treasury) as { n: number };
    return Number(r.n);
  }

  async listOpen(limit: number, after?: OpenCursor): Promise<readonly StoredProposal[]> {
    const rows = (after
      ? this.stmt(
          "select proposal, proof, version, updated_at from proposals where open = 1 and (updated_at > ? or (updated_at = ? and id > ?)) order by updated_at asc, id asc limit ?",
        ).all(after.updatedAt, after.updatedAt, after.id, limit)
      : this.stmt(
          "select proposal, proof, version, updated_at from proposals where open = 1 order by updated_at asc, id asc limit ?",
        ).all(limit)) as unknown as Row[];
    return rows.map(toStored);
  }

  async findByTx(
    network: NetworkName,
    hash: string,
    limit: number,
  ): Promise<readonly StoredProposal[]> {
    const rows = this.stmt(
      "select proposal, proof, version, updated_at from proposals where network = ? and instr(txs, ?) > 0 order by created_at desc, id desc limit ?",
    ).all(network, ` ${hash} `, limit) as unknown as Row[];
    return rows.map(toStored);
  }

  async stats(): Promise<{ proposals: number; open: number }> {
    const r = this.stmt(
      "select count(*) as n, coalesce(sum(open), 0) as o from proposals",
    ).get() as { n: number; o: number };
    return { proposals: Number(r.n), open: Number(r.o) };
  }

  async pruneUnapproved(time: number): Promise<number> {
    const res = this.stmt(
      "delete from proposals where open = 0 and approvals = 0 and status in ('expired', 'invalidated') and updated_at < ?",
    ).run(time);
    return Number(res.changes);
  }

  async close(): Promise<void> {
    this.cache.clear();
    this.db.close();
  }
}
