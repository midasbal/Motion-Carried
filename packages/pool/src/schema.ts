import type { Proposal } from "@motion-carried/core";
import { hostKeyOf, isClearHostKey, newFingerprintTag, pathKey } from "./hostkey.js";
import { txHashesOf } from "./store.js";

/**
 * The database schema, once, for both stores. A database holds a `schema_version` table and the
 * numbered steps below are applied in order, each only once, all inside one transaction that holds
 * a lock (Postgres) so two pool processes starting on the same database cannot collide. A step that
 * adds something never removes what an older pool still reads, but an older build does not start
 * against a database that holds a step it does not know (`migrate` refuses it), so a rollback past a
 * step first undoes that step with the statement written beside it.
 *
 * Step 1 is the schema as it stood when versions began. It is written to be harmless on a database
 * that already has it (the hosted pool's) and to bring a database from an earlier shape up to it.
 */

export type Param = string | number | null;

/** The few things a migration needs from a database, the same for SQLite and Postgres. Placeholders are `?`. */
export interface SchemaDb {
  readonly dialect: "sqlite" | "postgres";
  run(sql: string, ...params: Param[]): Promise<void>;
  all<T>(sql: string, ...params: Param[]): Promise<T[]>;
  /** The columns a table has now; empty when the table does not exist. */
  columns(table: string): Promise<ReadonlySet<string>>;
}

/** What `migrate` needs: one transaction that no other process can run a migration in at the same time. */
export interface Migrator {
  exclusive(fn: (db: SchemaDb) => Promise<void>): Promise<void>;
}

interface Step {
  readonly version: number;
  readonly name: string;
  readonly up: (db: SchemaDb, now: number) => Promise<void>;
}

const serial = (db: SchemaDb): string =>
  db.dialect === "postgres" ? "bigserial primary key" : "integer primary key autoincrement";

/** Add a column to a table that may or may not have it yet. True when it was added. */
async function addColumn(
  db: SchemaDb,
  table: string,
  column: string,
  definition: string,
): Promise<boolean> {
  if ((await db.columns(table)).has(column)) return false;
  await db.run(`alter table ${table} add column ${column} ${definition}`);
  return true;
}

const PAGE = 200;

/** Every proposal document, a page at a time, so a large table is never held in memory whole. */
async function eachProposal(
  db: SchemaDb,
  fn: (id: string, proposal: Proposal) => Promise<void>,
): Promise<void> {
  let after = "";
  for (;;) {
    const rows = await db.all<{ id: string; proposal: string }>(
      "select id, proposal from proposals where id > ? order by id limit ?",
      after,
      PAGE,
    );
    for (const r of rows) await fn(r.id, JSON.parse(r.proposal) as Proposal);
    const last = rows[rows.length - 1];
    if (!last || rows.length < PAGE) return;
    after = last.id;
  }
}

const hasPaid = (p: Proposal): number => (p.chunks.some((c) => c.state === "executed") ? 1 : 0);

async function baseline(db: SchemaDb): Promise<void> {
  await db.run(`create table if not exists proposals (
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
    proof text not null,
    number integer
  )`);
  // A database made before numbers existed: number its rows oldest first within their treasury.
  if (await addColumn(db, "proposals", "number", "integer")) {
    const rows = await db.all<{ id: string; network: string; treasury: string }>(
      "select id, network, treasury from proposals order by created_at asc, id asc",
    );
    const next = new Map<string, number>();
    for (const r of rows) {
      const key = `${r.network}|${r.treasury}`;
      const n = (next.get(key) ?? 0) + 1;
      next.set(key, n);
      await db.run("update proposals set number = ? where id = ?", n, r.id);
    }
  }
  await db.run(
    "create index if not exists proposals_by_treasury on proposals (network, treasury, created_at desc, id desc)",
  );
  await db.run("create index if not exists proposals_open on proposals (open, updated_at)");

  await db.run(`create table if not exists events (
    seq ${serial(db)},
    id text not null unique,
    network text not null,
    treasury text not null,
    proposal text not null,
    type text not null,
    at bigint not null,
    data text not null
  )`);
  await db.run(
    "create index if not exists events_by_treasury on events (network, treasury, seq desc)",
  );
  await db.run("create index if not exists events_by_proposal on events (proposal)");

  await db.run(`create table if not exists webhooks (
    id text primary key,
    network text not null,
    treasury text not null,
    url text not null,
    digest text not null,
    fingerprint text not null,
    format text not null,
    events text not null,
    labels integer not null,
    secret text,
    status text not null,
    reason text,
    fail_streak integer not null default 0,
    created_at bigint not null,
    last_at bigint,
    last_ok integer,
    last_result text,
    host_key text not null default '',
    unique (network, treasury, digest)
  )`);
  // A webhook stored before receivers were counted: its key comes from its URL, and its public tag
  // is replaced by a random one (the old tag was derived from the URL).
  if (await addColumn(db, "webhooks", "host_key", "text not null default ''")) {
    const rows = await db.all<{ id: string; url: string }>("select id, url from webhooks");
    for (const r of rows) {
      let host = "";
      try {
        host = new URL(r.url).hostname;
      } catch {
        // A stored URL that no longer parses keeps an empty key and is never counted.
      }
      await db.run(
        "update webhooks set host_key = ?, fingerprint = ? where id = ?",
        hostKeyOf(r.url),
        `${host}/${newFingerprintTag()}`,
        r.id,
      );
    }
  }
  await db.run("create index if not exists webhooks_by_host on webhooks (host_key, status)");
  await db.run(
    "create table if not exists webhook_proofs (key text primary key, expires_at bigint not null)",
  );

  await db.run(`create table if not exists deliveries (
    id ${serial(db)},
    webhook text not null,
    event text not null,
    status text not null,
    attempts integer not null default 0,
    next_at bigint not null,
    last_at bigint,
    last_result text
  )`);
  await db.run("create index if not exists deliveries_due on deliveries (status, next_at)");
  await db.run("create index if not exists deliveries_by_webhook on deliveries (webhook)");

  await db.run(`create table if not exists books (
    network text not null,
    treasury text not null,
    kind text not null,
    from_ledger bigint not null,
    at_creation integer not null,
    creation_tx text,
    registrant text,
    registered_at bigint not null,
    through_ledger bigint not null default 0,
    cursors text not null default '{}',
    gaps text not null default '[]',
    authority text not null default '[]',
    unknown_effects text not null default '[]',
    starts_at_creation integer,
    movements bigint not null default 0,
    last_sync_at bigint not null default 0,
    last_error text,
    cross_checks text not null default '[]',
    version integer not null default 1,
    primary key (network, treasury)
  )`);
  // Books made before the opening was verified. A row with at_creation set and no creation
  // transaction is read as "opening not verified".
  await addColumn(db, "books", "creation_tx", "text");
  await addColumn(db, "books", "registrant", "text");
  await db.run(`create table if not exists book_movements (
    network text not null,
    treasury text not null,
    id text not null,
    source text not null,
    ledger bigint not null,
    closed_at bigint not null,
    tx_hash text not null,
    asset text not null,
    delta text not null,
    kind text not null,
    counterparty text,
    muxed_id text,
    token text,
    folded integer,
    primary key (network, treasury, id)
  )`);
  await addColumn(db, "book_movements", "folded", "integer");
  await db.run(
    "create index if not exists book_movements_order on book_movements (network, treasury, ledger, id)",
  );
}

/** Which proposals hold a chunk behind a transaction hash: an indexed table instead of a text scan. */
async function transactionLookup(db: SchemaDb): Promise<void> {
  await db.run(`create table if not exists proposal_txs (
    network text not null,
    hash text not null,
    proposal text not null,
    primary key (network, hash, proposal)
  )`);
  await db.run("create index if not exists proposal_txs_by_proposal on proposal_txs (proposal)");
  await eachProposal(db, async (id, p) => {
    for (const hash of txHashesOf(p)) {
      await db.run(
        "insert into proposal_txs (network, hash, proposal) values (?, ?, ?) on conflict do nothing",
        p.network,
        hash,
        id,
      );
    }
  });
}

/** A proposal that paid anything is kept as the books' record; the flag says so without reading its document. */
async function paidFlag(db: SchemaDb): Promise<void> {
  await addColumn(db, "proposals", "paid", "integer not null default 0");
  await eachProposal(db, async (id, p) => {
    if (hasPaid(p) === 1) await db.run("update proposals set paid = 1 where id = ?", id);
  });
}

/** The last number issued per treasury, so a number is never given twice even after its proposal is deleted. */
async function proposalCounters(db: SchemaDb): Promise<void> {
  await db.run(`create table if not exists proposal_counters (
    network text not null,
    treasury text not null,
    last integer not null,
    primary key (network, treasury)
  )`);
  await db.run(
    `insert into proposal_counters (network, treasury, last)
     select network, treasury, coalesce(max(number), 0) from proposals where true group by network, treasury
     on conflict do nothing`,
  );
}

/**
 * When a book was last read, registered again or given new movements. Books that exist when this
 * step runs start their idle time now, so a deploy never releases one the day it ships.
 */
async function bookActivity(db: SchemaDb, now: number): Promise<void> {
  if (await addColumn(db, "books", "last_active_at", "bigint not null default 0")) {
    await db.run("update books set last_active_at = ?", now);
  }
}

async function webhookRotation(db: SchemaDb): Promise<void> {
  await addColumn(db, "webhooks", "rotated_at", "bigint");
}

/** Folded rows that took in transfers above the dust line, so a statement does not call them dust. */
async function bulkRows(db: SchemaDb): Promise<void> {
  await addColumn(db, "book_movements", "bulk", "integer");
}

/**
 * Private reads: the treasuries that turned them on, and the read tokens issued for them. A token
 * is stored as the hash of its secret only; the id is public.
 */
async function privateReads(db: SchemaDb): Promise<void> {
  await db.run(`create table if not exists private_treasuries (
    network text not null,
    treasury text not null,
    enabled_at bigint not null,
    enabled_by text not null,
    primary key (network, treasury)
  )`);
  await db.run(`create table if not exists read_tokens (
    id text primary key,
    network text not null,
    treasury text not null,
    kind text not null,
    hash text not null,
    issuer text not null,
    issued_at bigint not null,
    expires_at bigint not null,
    revoked_at bigint
  )`);
  await db.run(
    "create index if not exists read_tokens_by_treasury on read_tokens (network, treasury)",
  );
}

/**
 * A webhook for a shared chat service was counted under its host and path, and the path is the
 * bearer secret of the channel. Each such key becomes the host and a hash of the path. The hook
 * itself, its URL and its public name are untouched, so it still delivers and lists as before. A
 * pool that has a secret key then replaces the plain hash with a keyed one when it starts (see the
 * stores' `sealWebhooks`).
 */
async function hashedHostKeys(db: SchemaDb): Promise<void> {
  const rows = await db.all<{ id: string; host_key: string }>(
    "select id, host_key from webhooks where host_key like '%/%'",
  );
  for (const r of rows) {
    if (!isClearHostKey(r.host_key)) continue;
    const at = r.host_key.indexOf("/");
    await db.run(
      "update webhooks set host_key = ? where id = ?",
      pathKey(r.host_key.slice(0, at), r.host_key.slice(at)),
      r.id,
    );
  }
}

const STEPS: readonly Step[] = [
  { version: 1, name: "tables as first versioned", up: baseline },
  { version: 2, name: "transaction lookup table", up: transactionLookup },
  { version: 3, name: "paid flag on proposals", up: paidFlag },
  { version: 4, name: "proposal number counters", up: proposalCounters },
  { version: 5, name: "book activity", up: bookActivity },
  { version: 6, name: "webhook rotation time", up: webhookRotation },
  { version: 7, name: "folded rows above the dust line", up: bulkRows },
  { version: 8, name: "private reads", up: privateReads },
  { version: 9, name: "webhook host keys without paths", up: hashedHostKeys },
];

/** The highest version this build knows. A database above it was made by a newer pool. */
export const SCHEMA_VERSION = STEPS[STEPS.length - 1]?.version ?? 0;

/** Bring a database to the current schema. Safe to run again, and from several processes at once. */
export async function migrate(
  db: Migrator,
  now: () => number,
  log: (line: string) => void = () => {},
): Promise<void> {
  await db.exclusive(async (tx) => {
    await tx.run(
      "create table if not exists schema_version (version integer primary key, name text not null, applied_at bigint not null)",
    );
    const rows = await tx.all<{ v: number | string | null }>(
      "select max(version) as v from schema_version",
    );
    const done = Number(rows[0]?.v ?? 0);
    if (done > SCHEMA_VERSION) {
      throw new Error(
        `This database is at schema version ${done}, newer than this pool understands (${SCHEMA_VERSION}). Run a newer pool against it.`,
      );
    }
    for (const step of STEPS) {
      if (step.version <= done) continue;
      await step.up(tx, now());
      log(`database: schema step ${step.version} (${step.name}) applied`);
      await tx.run(
        "insert into schema_version (version, name, applied_at) values (?, ?, ?)",
        step.version,
        step.name,
        now(),
      );
    }
  });
}
