import {
  canonicalJson,
  type NetworkName,
  type Proposal,
  type ProposerProof,
} from "@motion-carried/core";
import postgres from "postgres";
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
  version: number | string;
  updated_at: number | string;
}

const toStored = (r: Row): StoredProposal => ({
  proposal: JSON.parse(r.proposal) as Proposal,
  proof: JSON.parse(r.proof) as ProposerProof,
  version: Number(r.version),
  updatedAt: Number(r.updated_at),
});

/**
 * The hosted store: Postgres through the `postgres` client (pure JavaScript, no dependencies, no
 * install script). The same table and the same compare-and-swap rule as the SQLite store.
 */
export class PostgresStore implements PoolStore {
  readonly kind = "postgres";
  private readonly sql: postgres.Sql;
  private ready: Promise<void> | undefined;

  constructor(url: string) {
    this.sql = postgres(url, { max: 5, idle_timeout: 20, onnotice: () => {} });
  }

  private init(): Promise<void> {
    this.ready ??= (async () => {
      await this.sql`
        create table if not exists proposals (
          id text primary key,
          network text not null,
          treasury text not null,
          creator text not null,
          status text not null,
          open integer not null,
          created_at bigint not null,
          updated_at bigint not null,
          version integer not null,
          proposal text not null,
          proof text not null
        )`;
      await this
        .sql`create index if not exists proposals_by_treasury on proposals (network, treasury, created_at desc, id desc)`;
      await this.sql`create index if not exists proposals_open on proposals (open, updated_at)`;
      await this.sql`alter table proposals add column if not exists txs text not null default ''`;
      await this
        .sql`alter table proposals add column if not exists approvals integer not null default 0`;
    })();
    return this.ready;
  }

  async get(id: string): Promise<StoredProposal | undefined> {
    await this.init();
    const rows = await this.sql<
      Row[]
    >`select proposal, proof, version, updated_at from proposals where id = ${id}`;
    const row = rows[0];
    return row ? toStored(row) : undefined;
  }

  async put(
    entry: { proposal: Proposal; proof: ProposerProof; updatedAt: number },
    expectedVersion: number | null,
  ): Promise<number> {
    await this.init();
    const p = entry.proposal;
    const open = isOpenStatus(p.status) ? 1 : 0;
    const body = canonicalJson(p);
    const proof = canonicalJson(entry.proof);
    if (expectedVersion === null) {
      const res = await this.sql`
        insert into proposals (id, network, treasury, creator, status, open, created_at, updated_at, version, proposal, proof, txs, approvals)
        values (${p.id}, ${p.network}, ${p.treasury}, ${p.creator}, ${p.status}, ${open}, ${p.createdAt}, ${entry.updatedAt}, 1, ${body}, ${proof}, ${txColumn(p)}, ${p.approvals.length})
        on conflict (id) do nothing`;
      if (res.count !== 1) throw new StoreConflict();
      return 1;
    }
    const res = await this.sql`
      update proposals set status = ${p.status}, open = ${open}, updated_at = ${entry.updatedAt},
        version = version + 1, proposal = ${body}, proof = ${proof}, txs = ${txColumn(p)},
        approvals = greatest(approvals, ${p.approvals.length})
      where id = ${p.id} and version = ${expectedVersion}`;
    if (res.count !== 1) throw new StoreConflict();
    return expectedVersion + 1;
  }

  async list(q: ListQuery): Promise<ListPage> {
    await this.init();
    const statuses = q.statuses && q.statuses.length > 0 ? [...q.statuses] : undefined;
    const rows = await this.sql<Row[]>`
      select proposal, proof, version, updated_at from proposals
      where network = ${q.network} and treasury = ${q.treasury}
        ${statuses ? this.sql`and status in ${this.sql(statuses)}` : this.sql``}
        ${q.cursor ? this.sql`and (created_at < ${q.cursor.createdAt} or (created_at = ${q.cursor.createdAt} and id < ${q.cursor.id}))` : this.sql``}
      order by created_at desc, id desc
      limit ${q.limit + 1}`;
    const items = rows.slice(0, q.limit).map(toStored);
    const last = items[items.length - 1];
    return rows.length > q.limit && last
      ? { items, next: { createdAt: last.proposal.createdAt, id: last.proposal.id } }
      : { items };
  }

  async countOpen(network: NetworkName, treasury: string): Promise<number> {
    await this.init();
    const rows = await this.sql<
      { n: string }[]
    >`select count(*) as n from proposals where network = ${network} and treasury = ${treasury} and open = 1`;
    return Number(rows[0]?.n ?? 0);
  }

  async listOpen(limit: number, after?: OpenCursor): Promise<readonly StoredProposal[]> {
    await this.init();
    const rows = await this.sql<Row[]>`
      select proposal, proof, version, updated_at from proposals
      where open = 1
        ${after ? this.sql`and (updated_at > ${after.updatedAt} or (updated_at = ${after.updatedAt} and id > ${after.id}))` : this.sql``}
      order by updated_at asc, id asc
      limit ${limit}`;
    return rows.map(toStored);
  }

  async findByTx(
    network: NetworkName,
    hash: string,
    limit: number,
  ): Promise<readonly StoredProposal[]> {
    await this.init();
    const rows = await this.sql<Row[]>`
      select proposal, proof, version, updated_at from proposals
      where network = ${network} and position(${` ${hash} `} in txs) > 0
      order by created_at desc, id desc
      limit ${limit}`;
    return rows.map(toStored);
  }

  async stats(): Promise<{ proposals: number; open: number }> {
    await this.init();
    const rows = await this.sql<
      { n: string; o: string }[]
    >`select count(*) as n, coalesce(sum(open), 0) as o from proposals`;
    return { proposals: Number(rows[0]?.n ?? 0), open: Number(rows[0]?.o ?? 0) };
  }

  async pruneUnapproved(time: number): Promise<number> {
    await this.init();
    const res = await this
      .sql`delete from proposals where open = 0 and approvals = 0 and status in ('expired', 'invalidated') and updated_at < ${time}`;
    return res.count;
  }

  async close(): Promise<void> {
    await this.sql.end({ timeout: 5 });
  }
}
