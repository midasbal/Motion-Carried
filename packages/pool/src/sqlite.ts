import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import {
  canonicalJson,
  type EventType,
  type MovementJson,
  type NetworkName,
  type PoolEvent,
  type Proposal,
  type ProposerProof,
} from "@motion-carried/core";
import {
  applyUpdate,
  type BookRegistration,
  type BookRevision,
  type BookRow,
  type BookState,
  emptyState,
  type MovementQuery,
  type SyncUpdate,
  stateFromRow,
} from "@motion-carried/indexer";
import { deriveEvents, type EventInfo, type NewEvent } from "./events.js";
import { hostKeyOf, newFingerprintTag } from "./hostkey.js";
import {
  type ClaimedDelivery,
  type DeliveryOutcome,
  type EventMark,
  type EventQuery,
  isOpenStatus,
  type ListPage,
  type ListQuery,
  type NewWebhook,
  type OpenCursor,
  type PoolStore,
  StoreConflict,
  type StoredProposal,
  txColumn,
  WEBHOOK_DISABLE_AFTER,
  WebhookCapReached,
  type WebhookCaps,
  type WebhookRow,
} from "./store.js";

interface Row {
  proposal: string;
  proof: string;
  version: number;
  updated_at: number;
  number: number | null;
}

interface EventRow {
  seq: number;
  id: string;
  network: string;
  treasury: string;
  proposal: string;
  type: string;
  at: number;
  data: string;
}

const eventOf = (r: EventRow): PoolEvent =>
  ({
    ...(JSON.parse(r.data) as Record<string, unknown>),
    seq: Number(r.seq),
    id: r.id,
    type: r.type as EventType,
    network: r.network as NetworkName,
    treasury: r.treasury,
    proposal: r.proposal,
    at: Number(r.at),
  }) as PoolEvent;

/** The parts of an event kept in its JSON column. */
const eventData = (e: NewEvent): string =>
  canonicalJson({
    short: e.short,
    ...(e.ledger === undefined ? {} : { ledger: e.ledger }),
    ...(e.tx === undefined ? {} : { tx: e.tx }),
    ...(e.approvals === undefined ? {} : { approvals: e.approvals }),
    ...(e.chunks === undefined ? {} : { chunks: e.chunks }),
    ...(e.reason === undefined ? {} : { reason: e.reason }),
  });

interface WebhookDbRow {
  id: string;
  network: string;
  treasury: string;
  url: string;
  digest: string;
  fingerprint: string;
  format: string;
  events: string;
  labels: number;
  secret: string | null;
  status: string;
  reason: string | null;
  fail_streak: number;
  created_at: number;
  last_at: number | null;
  last_ok: number | null;
  last_result: string | null;
}

const webhookOf = (r: WebhookDbRow): WebhookRow => ({
  id: r.id,
  network: r.network as NetworkName,
  treasury: r.treasury,
  url: r.url,
  digest: r.digest,
  fingerprint: r.fingerprint,
  format: r.format as WebhookRow["format"],
  events: JSON.parse(r.events) as EventType[],
  labels: r.labels === 1,
  secret: r.secret,
  status: r.status as WebhookRow["status"],
  ...(r.reason === null ? {} : { reason: r.reason }),
  failStreak: Number(r.fail_streak),
  createdAt: Number(r.created_at),
  ...(r.last_at === null ? {} : { lastAt: Number(r.last_at) }),
  ...(r.last_ok === null ? {} : { lastOk: r.last_ok === 1 }),
  ...(r.last_result === null ? {} : { lastResult: r.last_result }),
});

interface MovementRow {
  id: string;
  source: string;
  ledger: number | string;
  closed_at: number | string;
  tx_hash: string;
  asset: string;
  delta: string;
  kind: string;
  counterparty: string | null;
  muxed_id: string | null;
  token: string | null;
  folded: number | null;
}

const movementOf = (r: MovementRow): MovementJson => ({
  id: r.id,
  source: r.source as MovementJson["source"],
  ledger: Number(r.ledger),
  closedAt: Number(r.closed_at),
  txHash: r.tx_hash,
  asset: r.asset,
  delta: r.delta,
  kind: r.kind as MovementJson["kind"],
  ...(r.counterparty === null ? {} : { counterparty: r.counterparty }),
  ...(r.muxed_id === null ? {} : { muxedId: r.muxed_id }),
  ...(r.token === null ? {} : { token: r.token }),
  ...(r.folded === null || r.folded === undefined ? {} : { folded: Number(r.folded) }),
});

const toStored = (r: Row): StoredProposal => ({
  proposal: JSON.parse(r.proposal) as Proposal,
  proof: JSON.parse(r.proof) as ProposerProof,
  version: r.version,
  updatedAt: r.updated_at,
  number: Number(r.number ?? 0),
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
      create table if not exists events (
        seq integer primary key autoincrement,
        id text not null unique,
        network text not null,
        treasury text not null,
        proposal text not null,
        type text not null,
        at integer not null,
        data text not null
      );
      create index if not exists events_by_treasury on events (network, treasury, seq desc);
      create index if not exists events_by_proposal on events (proposal);
      create table if not exists webhooks (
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
        created_at integer not null,
        last_at integer,
        last_ok integer,
        last_result text,
        unique (network, treasury, digest)
      );
      create table if not exists deliveries (
        id integer primary key autoincrement,
        webhook text not null,
        event text not null,
        status text not null,
        attempts integer not null default 0,
        next_at integer not null,
        last_at integer,
        last_result text
      );
      create index if not exists deliveries_due on deliveries (status, next_at);
      create index if not exists deliveries_by_webhook on deliveries (webhook);
      create table if not exists books (
        network text not null,
        treasury text not null,
        kind text not null,
        from_ledger integer not null,
        at_creation integer not null,
        creation_tx text,
        registrant text,
        registered_at integer not null,
        through_ledger integer not null default 0,
        cursors text not null default '{}',
        gaps text not null default '[]',
        authority text not null default '[]',
        unknown_effects text not null default '[]',
        starts_at_creation integer,
        movements integer not null default 0,
        last_sync_at integer not null default 0,
        last_error text,
        cross_checks text not null default '[]',
        version integer not null default 1,
        primary key (network, treasury)
      );
      create table if not exists book_movements (
        network text not null,
        treasury text not null,
        id text not null,
        source text not null,
        ledger integer not null,
        closed_at integer not null,
        tx_hash text not null,
        asset text not null,
        delta text not null,
        kind text not null,
        counterparty text,
        muxed_id text,
        token text,
        folded integer,
        primary key (network, treasury, id)
      );
      create index if not exists book_movements_order on book_movements (network, treasury, ledger, id);
    `);
    const columns = new Set(
      (this.db.prepare("pragma table_info(proposals)").all() as { name: string }[]).map(
        (c) => c.name,
      ),
    );
    const added = !columns.has("txs") || !columns.has("approvals");
    if (!columns.has("txs"))
      this.db.exec("alter table proposals add column txs text not null default ''");
    if (!columns.has("approvals"))
      this.db.exec("alter table proposals add column approvals integer not null default 0");
    // Books made before the opening was verified: the creation transaction and registrant columns are
    // new. A row with `at_creation` set but no creation transaction is read as "opening not verified".
    const bookColumns = new Set(
      (this.db.prepare("pragma table_info(books)").all() as { name: string }[]).map((c) => c.name),
    );
    if (!bookColumns.has("creation_tx"))
      this.db.exec("alter table books add column creation_tx text");
    if (!bookColumns.has("registrant"))
      this.db.exec("alter table books add column registrant text");
    const moveColumns = new Set(
      (this.db.prepare("pragma table_info(book_movements)").all() as { name: string }[]).map(
        (c) => c.name,
      ),
    );
    if (!moveColumns.has("folded"))
      this.db.exec("alter table book_movements add column folded integer");
    if (added) this.backfill();
    if (!columns.has("number")) {
      this.db.exec("alter table proposals add column number integer");
      this.numberExisting();
    }
    this.hookSchema();
  }

  /**
   * Webhook columns and tables added after the first release: the receiver key the per-host cap
   * counts, and the record of used proofs. Hooks stored before get their key from their URL and a
   * new random public tag (their old tag was derived from the URL).
   */
  private hookSchema(): void {
    this.db.exec(
      "create table if not exists webhook_proofs (key text primary key, expires_at integer not null)",
    );
    const cols = new Set(
      (this.db.prepare("pragma table_info(webhooks)").all() as { name: string }[]).map(
        (c) => c.name,
      ),
    );
    if (!cols.has("host_key")) {
      this.db.exec("alter table webhooks add column host_key text not null default ''");
      const rows = this.db.prepare("select id, url from webhooks").all() as {
        id: string;
        url: string;
      }[];
      const update = this.db.prepare(
        "update webhooks set host_key = ?, fingerprint = ? where id = ?",
      );
      for (const r of rows) {
        let host = "";
        try {
          host = new URL(r.url).hostname;
        } catch {
          // A stored URL that no longer parses keeps an empty key and is never counted.
        }
        update.run(hostKeyOf(r.url), `${host}/${newFingerprintTag()}`, r.id);
      }
    }
    this.db.exec("create index if not exists webhooks_by_host on webhooks (host_key, status)");
  }

  /** Give rows stored before numbers existed their running number, oldest first, per treasury. */
  private numberExisting(): void {
    this.db.exec("begin immediate");
    try {
      const rows = this.db
        .prepare("select id, network, treasury from proposals order by created_at asc, id asc")
        .all() as { id: string; network: string; treasury: string }[];
      const next = new Map<string, number>();
      const update = this.db.prepare("update proposals set number = ? where id = ?");
      for (const r of rows) {
        const k = `${r.network}|${r.treasury}`;
        const n = (next.get(k) ?? 0) + 1;
        next.set(k, n);
        update.run(n, r.id);
      }
      this.db.exec("commit");
    } catch (e) {
      this.db.exec("rollback");
      throw e;
    }
  }

  /**
   * Rows written before the queried columns existed carry their defaults. Fill both from the stored
   * document, once, so the transaction lookup finds old payouts and retention never treats an
   * approved proposal as unapproved.
   */
  private backfill(): void {
    this.db.exec("begin immediate");
    try {
      const rows = this.db.prepare("select id, proposal from proposals").all() as {
        id: string;
        proposal: string;
      }[];
      const update = this.db.prepare("update proposals set txs = ?, approvals = ? where id = ?");
      for (const r of rows) {
        const p = JSON.parse(r.proposal) as Proposal;
        update.run(txColumn(p), p.approvals.length, r.id);
      }
      this.db.exec("commit");
    } catch (e) {
      this.db.exec("rollback");
      throw e;
    }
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
      "select proposal, proof, version, updated_at, number from proposals where id = ?",
    ).get(id) as Row | undefined;
    return row ? toStored(row) : undefined;
  }

  async put(
    entry: { proposal: Proposal; proof: ProposerProof; updatedAt: number },
    expectedVersion: number | null,
    info: EventInfo = {},
  ): Promise<number> {
    const p = entry.proposal;
    const open = isOpenStatus(p.status) ? 1 : 0;
    const body = canonicalJson(p);
    const proof = canonicalJson(entry.proof);
    // The proposal and its events are one transaction: a change is never stored without its events.
    this.db.exec("begin immediate");
    try {
      let prev: Proposal | undefined;
      if (expectedVersion === null) {
        try {
          this.stmt(
            "insert into proposals (id, network, treasury, creator, status, open, created_at, updated_at, version, proposal, proof, txs, approvals, number) values (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, (select coalesce(max(number), 0) + 1 from proposals where network = ? and treasury = ?))",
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
            p.network,
            p.treasury,
          );
        } catch (e) {
          if (/UNIQUE constraint failed|PRIMARY KEY/i.test(String(e))) throw new StoreConflict();
          throw e;
        }
      } else {
        const old = this.stmt("select proposal from proposals where id = ? and version = ?").get(
          p.id,
          expectedVersion,
        ) as { proposal: string } | undefined;
        if (!old) throw new StoreConflict();
        prev = JSON.parse(old.proposal) as Proposal;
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
      }
      for (const e of deriveEvents(prev, p, entry.updatedAt, info)) {
        const ins = this.stmt(
          "insert or ignore into events (id, network, treasury, proposal, type, at, data) values (?, ?, ?, ?, ?, ?, ?)",
        ).run(e.id, e.network, e.treasury, e.proposal, e.type, e.at, eventData(e));
        if (Number(ins.changes) === 1) {
          this.stmt(
            "insert into deliveries (webhook, event, status, attempts, next_at) select id, ?, 'pending', 0, ? from webhooks where network = ? and treasury = ? and status = 'active'",
          ).run(e.id, e.at, e.network, e.treasury);
        }
      }
      this.db.exec("commit");
    } catch (e) {
      this.db.exec("rollback");
      throw e;
    }
    return expectedVersion === null ? 1 : expectedVersion + 1;
  }

  async listEvents(q: EventQuery): Promise<readonly PoolEvent[]> {
    const rows = (q.after === undefined
      ? this.stmt(
          "select seq, id, network, treasury, proposal, type, at, data from events where network = ? and treasury = ? order by seq desc limit ?",
        ).all(q.network, q.treasury, q.limit)
      : this.stmt(
          "select seq, id, network, treasury, proposal, type, at, data from events where network = ? and treasury = ? and seq > ? order by seq asc limit ?",
        ).all(q.network, q.treasury, q.after, q.limit)) as unknown as EventRow[];
    return rows.map(eventOf);
  }

  async eventMark(network: NetworkName, treasury: string): Promise<EventMark> {
    const r = this.stmt(
      "select count(*) as n, coalesce(max(seq), 0) as top from events where network = ? and treasury = ?",
    ).get(network, treasury) as { n: number; top: number };
    return { count: Number(r.n), maxSeq: Number(r.top) };
  }

  async upsertWebhook(w: NewWebhook, now: number, caps?: WebhookCaps): Promise<WebhookRow> {
    const hostKey = hostKeyOf(w.url);
    // Count and write in one transaction: two registrations cannot both fit under a cap for one.
    this.db.exec("begin immediate");
    try {
      const existing = this.stmt(
        "select id, status from webhooks where network = ? and treasury = ? and digest = ?",
      ).get(w.network, w.treasury, w.digest) as { id: string; status: string } | undefined;
      if (caps) {
        if (!existing) {
          const n = this.stmt(
            "select count(*) as n from webhooks where network = ? and treasury = ?",
          ).get(w.network, w.treasury) as { n: number };
          if (Number(n.n) >= caps.perTreasury)
            throw new WebhookCapReached("treasury", caps.perTreasury);
        }
        if (hostKey !== "" && existing?.status !== "active") {
          const n = this.stmt(
            "select count(*) as n from webhooks where host_key = ? and status = 'active'",
          ).get(hostKey) as { n: number };
          if (Number(n.n) >= caps.perHost) throw new WebhookCapReached("host", caps.perHost);
        }
      }
      if (existing) {
        // The failure count is kept: registering again must not be a way to start counting from zero.
        // A hook that was switched off has one failure left, so a receiver that still fails is off again at once.
        this.stmt(
          "update webhooks set format = ?, events = ?, labels = ?, secret = ?, status = 'active', reason = null, fail_streak = min(fail_streak, ?) where id = ?",
        ).run(
          w.format,
          canonicalJson(w.events),
          w.labels ? 1 : 0,
          w.secret,
          WEBHOOK_DISABLE_AFTER - 1,
          existing.id,
        );
      } else {
        this.stmt(
          "insert into webhooks (id, network, treasury, url, digest, fingerprint, format, events, labels, secret, status, fail_streak, created_at, host_key) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, ?, ?)",
        ).run(
          w.id,
          w.network,
          w.treasury,
          w.url,
          w.digest,
          w.fingerprint,
          w.format,
          canonicalJson(w.events),
          w.labels ? 1 : 0,
          w.secret,
          now,
          hostKey,
        );
      }
      const row = this.stmt(
        "select * from webhooks where network = ? and treasury = ? and digest = ?",
      ).get(w.network, w.treasury, w.digest) as unknown as WebhookDbRow;
      this.db.exec("commit");
      return webhookOf(row);
    } catch (e) {
      this.db.exec("rollback");
      throw e;
    }
  }

  async useWebhookProof(key: string, now: number, expiresAt: number): Promise<boolean> {
    this.stmt("delete from webhook_proofs where expires_at < ?").run(now);
    const res = this.stmt(
      "insert or ignore into webhook_proofs (key, expires_at) values (?, ?)",
    ).run(key, expiresAt);
    return Number(res.changes) === 1;
  }

  async webhooksOf(network: NetworkName, treasury: string): Promise<readonly WebhookRow[]> {
    const rows = this.stmt(
      "select * from webhooks where network = ? and treasury = ? order by created_at asc, id asc",
    ).all(network, treasury) as unknown as WebhookDbRow[];
    return rows.map(webhookOf);
  }

  async getWebhook(id: string): Promise<WebhookRow | undefined> {
    const row = this.stmt("select * from webhooks where id = ?").get(id) as
      | WebhookDbRow
      | undefined;
    return row ? webhookOf(row) : undefined;
  }

  async removeWebhook(id: string): Promise<boolean> {
    this.db.exec("begin immediate");
    try {
      this.stmt("delete from deliveries where webhook = ?").run(id);
      const res = this.stmt("delete from webhooks where id = ?").run(id);
      this.db.exec("commit");
      return Number(res.changes) === 1;
    } catch (e) {
      this.db.exec("rollback");
      throw e;
    }
  }

  async claimDeliveries(
    now: number,
    limit: number,
    leaseSeconds: number,
  ): Promise<readonly ClaimedDelivery[]> {
    this.db.exec("begin immediate");
    try {
      const due = this.stmt(
        "select d.id as id, d.attempts as attempts, d.webhook as webhook, d.event as event from deliveries d join webhooks w on w.id = d.webhook where d.status = 'pending' and d.next_at <= ? and w.status = 'active' order by d.next_at asc, d.id asc limit ?",
      ).all(now, limit) as unknown as {
        id: number;
        attempts: number;
        webhook: string;
        event: string;
      }[];
      const out: ClaimedDelivery[] = [];
      for (const d of due) {
        this.stmt("update deliveries set next_at = ? where id = ?").run(now + leaseSeconds, d.id);
        const w = this.stmt("select * from webhooks where id = ?").get(d.webhook) as
          | WebhookDbRow
          | undefined;
        const e = this.stmt(
          "select seq, id, network, treasury, proposal, type, at, data from events where id = ?",
        ).get(d.event) as EventRow | undefined;
        if (!w || !e) {
          this.stmt("update deliveries set status = 'dead', last_result = 'gone' where id = ?").run(
            d.id,
          );
          continue;
        }
        out.push({
          id: Number(d.id),
          attempts: Number(d.attempts),
          webhook: webhookOf(w),
          event: eventOf(e),
        });
      }
      this.db.exec("commit");
      return out;
    } catch (e) {
      this.db.exec("rollback");
      throw e;
    }
  }

  async finishDelivery(id: number, outcome: DeliveryOutcome, now: number): Promise<void> {
    this.db.exec("begin immediate");
    try {
      const d = this.stmt("select webhook from deliveries where id = ?").get(id) as
        | { webhook: string }
        | undefined;
      if (!d) {
        this.db.exec("commit");
        return;
      }
      if (outcome.kind === "skip") {
        this.stmt("update deliveries set status = 'done', last_at = ? where id = ?").run(now, id);
      } else if (outcome.kind === "defer") {
        // Held back by a send limit: no attempt used, no failure counted against the hook.
        this.stmt("update deliveries set next_at = ?, last_result = ? where id = ?").run(
          outcome.at,
          outcome.result,
          id,
        );
      } else if (outcome.kind === "ok") {
        this.stmt(
          "update deliveries set status = 'done', attempts = attempts + 1, last_at = ?, last_result = ? where id = ?",
        ).run(now, outcome.result, id);
        this.stmt(
          "update webhooks set fail_streak = 0, last_at = ?, last_ok = 1, last_result = ? where id = ?",
        ).run(now, outcome.result, d.webhook);
      } else {
        const result = outcome.result;
        if (outcome.kind === "retry") {
          this.stmt(
            "update deliveries set attempts = attempts + 1, next_at = ?, last_at = ?, last_result = ? where id = ?",
          ).run(outcome.at, now, result, id);
        } else {
          this.stmt(
            "update deliveries set status = 'dead', attempts = attempts + 1, last_at = ?, last_result = ? where id = ?",
          ).run(now, result, id);
        }
        this.stmt(
          "update webhooks set fail_streak = fail_streak + 1, last_at = ?, last_ok = 0, last_result = ? where id = ?",
        ).run(now, result, d.webhook);
        const w = this.stmt("select fail_streak from webhooks where id = ?").get(d.webhook) as
          | { fail_streak: number }
          | undefined;
        const tooMany = w !== undefined && Number(w.fail_streak) >= WEBHOOK_DISABLE_AFTER;
        if (outcome.kind === "dead" && outcome.disable !== undefined) {
          this.disable(d.webhook, outcome.disable);
        } else if (tooMany) {
          this.disable(d.webhook, "Deliveries kept failing");
        }
      }
      this.db.exec("commit");
    } catch (e) {
      this.db.exec("rollback");
      throw e;
    }
  }

  private disable(webhook: string, reason: string): void {
    this.stmt("update webhooks set status = 'disabled', reason = ? where id = ?").run(
      reason,
      webhook,
    );
    this.stmt(
      "update deliveries set status = 'dead', last_result = 'webhook disabled' where webhook = ? and status = 'pending'",
    ).run(webhook);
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
    const sql = `select proposal, proof, version, updated_at, number from proposals where ${where.join(" and ")} order by created_at desc, id desc limit ?`;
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
          "select proposal, proof, version, updated_at, number from proposals where open = 1 and (updated_at > ? or (updated_at = ? and id > ?)) order by updated_at asc, id asc limit ?",
        ).all(after.updatedAt, after.updatedAt, after.id, limit)
      : this.stmt(
          "select proposal, proof, version, updated_at, number from proposals where open = 1 order by updated_at asc, id asc limit ?",
        ).all(limit)) as unknown as Row[];
    return rows.map(toStored);
  }

  async findByTx(
    network: NetworkName,
    hash: string,
    limit: number,
  ): Promise<readonly StoredProposal[]> {
    const rows = this.stmt(
      "select proposal, proof, version, updated_at, number from proposals where network = ? and instr(txs, ?) > 0 order by created_at desc, id desc limit ?",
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
    this.db.exec("begin immediate");
    try {
      const where =
        "open = 0 and approvals = 0 and status in ('expired', 'invalidated') and updated_at < ?";
      // Events go with their proposal, so the log never outlives what it describes.
      this.stmt(
        `delete from deliveries where event in (select id from events where proposal in (select id from proposals where ${where}))`,
      ).run(time);
      this.stmt(
        `delete from events where proposal in (select id from proposals where ${where})`,
      ).run(time);
      const res = this.stmt(`delete from proposals where ${where}`).run(time);
      // Finished delivery records are kept only as long as proposals are. A record that was never
      // tried (its hook was removed or switched off) has no last_at, so its due time dates it.
      this.stmt(
        "delete from deliveries where status != 'pending' and coalesce(last_at, next_at) < ?",
      ).run(time);
      this.db.exec("commit");
      return Number(res.changes);
    } catch (e) {
      this.db.exec("rollback");
      throw e;
    }
  }

  async registerBook(
    reg: BookRegistration,
  ): Promise<{ readonly state: BookState; readonly created: boolean }> {
    const res = this.stmt(
      "insert or ignore into books (network, treasury, kind, from_ledger, at_creation, creation_tx, registrant, registered_at) values (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      reg.network,
      reg.treasury,
      reg.kind,
      reg.fromLedger,
      reg.atCreation ? 1 : 0,
      reg.creationTx ?? null,
      reg.registrant ?? null,
      reg.registeredAt,
    );
    const created = Number(res.changes) === 1;
    const existing = await this.getBook(reg.network, reg.treasury);
    return { state: existing ?? emptyState(reg), created };
  }

  async reviseBook(network: NetworkName, treasury: string, rev: BookRevision): Promise<BookState> {
    this.db.exec("begin immediate");
    try {
      const row = this.stmt("select * from books where network = ? and treasury = ?").get(
        network,
        treasury,
      ) as BookRow | undefined;
      if (!row) throw new Error("This treasury is not registered.");
      const widen = row.kind === "smart" && rev.fromLedger < Number(row.from_ledger);
      // An earlier start restarts the scan from it; movements already kept are not kept twice.
      this.stmt(
        `update books set from_ledger = ?, at_creation = ?, creation_tx = ?${widen ? ", through_ledger = 0, gaps = '[]'" : ""}, version = version + 1 where network = ? and treasury = ?`,
      ).run(
        widen ? rev.fromLedger : Number(row.from_ledger),
        rev.atCreation || stateFromRow(row).registration.atCreation ? 1 : 0,
        rev.creationTx ?? row.creation_tx ?? null,
        network,
        treasury,
      );
      this.db.exec("commit");
    } catch (e) {
      this.db.exec("rollback");
      throw e;
    }
    const state = await this.getBook(network, treasury);
    if (!state) throw new Error("This treasury is not registered.");
    return state;
  }

  async countBooksBy(registrant: string): Promise<number> {
    const row = this.stmt("select count(*) as n from books where registrant = ?").get(
      registrant,
    ) as { n: number };
    return Number(row.n);
  }

  async getBook(network: NetworkName, treasury: string): Promise<BookState | undefined> {
    const row = this.stmt("select * from books where network = ? and treasury = ?").get(
      network,
      treasury,
    ) as BookRow | undefined;
    return row ? stateFromRow(row) : undefined;
  }

  async listBooks(limit: number): Promise<readonly BookState[]> {
    const rows = this.stmt(
      "select * from books order by last_sync_at asc, treasury asc limit ?",
    ).all(limit) as unknown as BookRow[];
    return rows.map(stateFromRow);
  }

  async countBooks(): Promise<number> {
    const row = this.stmt("select count(*) as n from books").get() as { n: number };
    return Number(row.n);
  }

  async applySync(network: NetworkName, treasury: string, update: SyncUpdate): Promise<BookState> {
    this.db.exec("begin immediate");
    try {
      const row = this.stmt("select * from books where network = ? and treasury = ?").get(
        network,
        treasury,
      ) as BookRow | undefined;
      if (!row) throw new Error("This treasury is not registered.");
      const insert = this.stmt(
        "insert or ignore into book_movements (network, treasury, id, source, ledger, closed_at, tx_hash, asset, delta, kind, counterparty, muxed_id, token, folded) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (const m of update.movements) {
        insert.run(
          network,
          treasury,
          m.id,
          m.source,
          m.ledger,
          m.closedAt,
          m.txHash,
          m.asset,
          m.delta,
          m.kind,
          m.counterparty ?? null,
          m.muxedId ?? null,
          m.token ?? null,
          m.folded ?? null,
        );
      }
      const count = this.stmt(
        "select count(*) as n from book_movements where network = ? and treasury = ?",
      ).get(network, treasury) as { n: number };
      const next = applyUpdate(stateFromRow(row), update, Number(count.n));
      this.stmt(
        "update books set through_ledger = ?, cursors = ?, gaps = ?, authority = ?, unknown_effects = ?, starts_at_creation = ?, movements = ?, last_sync_at = ?, last_error = ?, cross_checks = ?, version = ? where network = ? and treasury = ?",
      ).run(
        next.throughLedger,
        JSON.stringify(next.cursors),
        JSON.stringify(next.gaps),
        JSON.stringify(next.authority),
        JSON.stringify(next.unknownEffects),
        next.startsAtCreation === undefined ? null : next.startsAtCreation ? 1 : 0,
        next.movements,
        next.lastSyncAt,
        next.lastError ?? null,
        JSON.stringify(next.crossChecks),
        next.version,
        network,
        treasury,
      );
      this.db.exec("commit");
      return next;
    } catch (e) {
      this.db.exec("rollback");
      throw e;
    }
  }

  async movementsOf(
    network: NetworkName,
    treasury: string,
    q: MovementQuery,
  ): Promise<readonly MovementJson[]> {
    const rows = this.stmt(
      `select * from book_movements where network = ? and treasury = ?${q.asset ? " and asset = ?" : ""}${q.after ? " and (ledger, id) > (select ledger, id from book_movements where network = ? and treasury = ? and id = ?)" : ""} order by ledger asc, id asc limit ?`,
    ).all(
      ...[network, treasury],
      ...(q.asset ? [q.asset] : []),
      ...(q.after ? [network, treasury, q.after] : []),
      q.limit,
    ) as unknown as MovementRow[];
    return rows.map(movementOf);
  }

  async close(): Promise<void> {
    this.cache.clear();
    this.db.close();
  }
}
