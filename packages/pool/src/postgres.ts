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
import postgres from "postgres";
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
  version: number | string;
  number: number | string | null;
  updated_at: number | string;
}

interface EventRow {
  seq: number | string;
  id: string;
  network: string;
  treasury: string;
  proposal: string;
  type: string;
  at: number | string;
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
  folded: number | string | null;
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
  created_at: number | string;
  last_at: number | string | null;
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
  labels: Number(r.labels) === 1,
  secret: r.secret,
  status: r.status as WebhookRow["status"],
  ...(r.reason === null ? {} : { reason: r.reason }),
  failStreak: Number(r.fail_streak),
  createdAt: Number(r.created_at),
  ...(r.last_at === null ? {} : { lastAt: Number(r.last_at) }),
  ...(r.last_ok === null ? {} : { lastOk: Number(r.last_ok) === 1 }),
  ...(r.last_result === null ? {} : { lastResult: r.last_result }),
});

const toStored = (r: Row): StoredProposal => ({
  proposal: JSON.parse(r.proposal) as Proposal,
  proof: JSON.parse(r.proof) as ProposerProof,
  version: Number(r.version),
  updatedAt: Number(r.updated_at),
  number: Number(r.number ?? 0),
});

/**
 * The hosted store: Postgres through the `postgres` client (pure JavaScript, no dependencies, no
 * install script). The same table and the same compare-and-swap rule as the SQLite store.
 */
export class PostgresStore implements PoolStore {
  readonly kind = "postgres";
  private readonly sql: postgres.Sql;
  private ready: Promise<void> | undefined;

  /** `connections` is the size of the connection pool; an engine that serves one session (the embedded one used in tests) needs 1. */
  constructor(url: string, connections = 5) {
    this.sql = postgres(url, { max: connections, idle_timeout: 20, onnotice: () => {} });
  }

  private init(): Promise<void> {
    if (this.ready) return this.ready;
    const attempt = (async () => {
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
      await this.sql`create table if not exists events (
        seq bigserial primary key,
        id text not null unique,
        network text not null,
        treasury text not null,
        proposal text not null,
        type text not null,
        at bigint not null,
        data text not null
      )`;
      await this
        .sql`create index if not exists events_by_treasury on events (network, treasury, seq desc)`;
      await this.sql`create index if not exists events_by_proposal on events (proposal)`;
      await this.sql`create table if not exists webhooks (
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
        unique (network, treasury, digest)
      )`;
      await this.sql`create table if not exists deliveries (
        id bigserial primary key,
        webhook text not null,
        event text not null,
        status text not null,
        attempts integer not null default 0,
        next_at bigint not null,
        last_at bigint,
        last_result text
      )`;
      await this.sql`create index if not exists deliveries_due on deliveries (status, next_at)`;
      await this.sql`create index if not exists deliveries_by_webhook on deliveries (webhook)`;
      await this.hookSchema();
      await this.sql`create table if not exists books (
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
      )`;
      await this.sql`create table if not exists book_movements (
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
      )`;
      // Books made before the opening was verified: new columns. A row with at_creation set and no
      // creation transaction is read as "opening not verified".
      await this.sql`alter table books add column if not exists creation_tx text`;
      await this.sql`alter table books add column if not exists registrant text`;
      await this.sql`alter table book_movements add column if not exists folded integer`;
      await this
        .sql`create index if not exists book_movements_order on book_movements (network, treasury, ledger, id)`;
      const present = await this.sql<{ column_name: string }[]>`
        select column_name from information_schema.columns
        where table_name = 'proposals' and table_schema = current_schema()`;
      const have = new Set(present.map((c) => c.column_name));
      await this.sql`alter table proposals add column if not exists txs text not null default ''`;
      await this
        .sql`alter table proposals add column if not exists approvals integer not null default 0`;
      await this.sql`alter table proposals add column if not exists number integer`;
      if (!have.has("number")) {
        // Rows from before numbers existed are numbered oldest first within their treasury.
        await this.sql`
          update proposals p set number = r.n
          from (select id, row_number() over (partition by network, treasury order by created_at, id) as n from proposals) r
          where p.id = r.id and p.number is null`;
      }
      // Rows written before these columns existed carry their defaults; fill them from the stored
      // document, once, so the transaction lookup and retention see old rows correctly.
      if (!have.has("txs") || !have.has("approvals")) {
        await this.sql.begin(async (tx) => {
          const rows = await tx<
            { id: string; proposal: string }[]
          >`select id, proposal from proposals`;
          for (const r of rows) {
            const doc = JSON.parse(r.proposal) as Proposal;
            await tx`update proposals set txs = ${txColumn(doc)}, approvals = ${doc.approvals.length} where id = ${r.id}`;
          }
        });
      }
    })();
    this.ready = attempt;
    // A failed first connection is not kept for the life of the process: the next call tries again.
    attempt.catch(() => {
      if (this.ready === attempt) this.ready = undefined;
    });
    return attempt;
  }

  /**
   * Webhook columns and tables added after the first release: the receiver key the per-host cap
   * counts, and the record of used proofs. Hooks stored before get their key from their URL and a
   * new random public tag (their old tag was derived from the URL).
   */
  private async hookSchema(): Promise<void> {
    await this
      .sql`create table if not exists webhook_proofs (key text primary key, expires_at bigint not null)`;
    const present = await this.sql<{ column_name: string }[]>`
      select column_name from information_schema.columns
      where table_name = 'webhooks' and table_schema = current_schema()`;
    if (!present.some((c) => c.column_name === "host_key")) {
      await this.sql.begin(async (tx) => {
        await tx`alter table webhooks add column if not exists host_key text not null default ''`;
        const rows = await tx<{ id: string; url: string }[]>`select id, url from webhooks`;
        for (const r of rows) {
          let host = "";
          try {
            host = new URL(r.url).hostname;
          } catch {
            // A stored URL that no longer parses keeps an empty key and is never counted.
          }
          await tx`update webhooks set host_key = ${hostKeyOf(r.url)}, fingerprint = ${`${host}/${newFingerprintTag()}`} where id = ${r.id}`;
        }
      });
    }
    await this.sql`create index if not exists webhooks_by_host on webhooks (host_key, status)`;
  }

  async get(id: string): Promise<StoredProposal | undefined> {
    await this.init();
    const rows = await this.sql<
      Row[]
    >`select proposal, proof, version, updated_at, number from proposals where id = ${id}`;
    const row = rows[0];
    return row ? toStored(row) : undefined;
  }

  async put(
    entry: { proposal: Proposal; proof: ProposerProof; updatedAt: number },
    expectedVersion: number | null,
    info: EventInfo = {},
  ): Promise<number> {
    await this.init();
    const p = entry.proposal;
    const open = isOpenStatus(p.status) ? 1 : 0;
    const body = canonicalJson(p);
    const proof = canonicalJson(entry.proof);
    // The proposal and its events are one transaction: a change is never stored without its events.
    return this.sql.begin(async (tx) => {
      let prev: Proposal | undefined;
      if (expectedVersion === null) {
        // One writer at a time per treasury, so two new proposals never take the same number.
        await tx`select pg_advisory_xact_lock(hashtext(${`${p.network}|${p.treasury}`}))`;
        const res = await tx`
          insert into proposals (id, network, treasury, creator, status, open, created_at, updated_at, version, proposal, proof, txs, approvals, number)
          values (${p.id}, ${p.network}, ${p.treasury}, ${p.creator}, ${p.status}, ${open}, ${p.createdAt}, ${entry.updatedAt}, 1, ${body}, ${proof}, ${txColumn(p)}, ${p.approvals.length},
            (select coalesce(max(number), 0) + 1 from proposals where network = ${p.network} and treasury = ${p.treasury}))
          on conflict (id) do nothing`;
        if (res.count !== 1) throw new StoreConflict();
      } else {
        const old = await tx<
          { proposal: string }[]
        >`select proposal from proposals where id = ${p.id} and version = ${expectedVersion} for update`;
        if (!old[0]) throw new StoreConflict();
        prev = JSON.parse(old[0].proposal) as Proposal;
        const res = await tx`
          update proposals set status = ${p.status}, open = ${open}, updated_at = ${entry.updatedAt},
            version = version + 1, proposal = ${body}, proof = ${proof}, txs = ${txColumn(p)},
            approvals = greatest(approvals, ${p.approvals.length})
          where id = ${p.id} and version = ${expectedVersion}`;
        if (res.count !== 1) throw new StoreConflict();
      }
      for (const e of deriveEvents(prev, p, entry.updatedAt, info)) {
        const ins = await tx`
          insert into events (id, network, treasury, proposal, type, at, data)
          values (${e.id}, ${e.network}, ${e.treasury}, ${e.proposal}, ${e.type}, ${e.at}, ${eventData(e)})
          on conflict (id) do nothing`;
        if (ins.count === 1) {
          await tx`
            insert into deliveries (webhook, event, status, attempts, next_at)
            select id, ${e.id}, 'pending', 0, ${e.at} from webhooks
            where network = ${e.network} and treasury = ${e.treasury} and status = 'active'`;
        }
      }
      return expectedVersion === null ? 1 : expectedVersion + 1;
    });
  }

  async listEvents(q: EventQuery): Promise<readonly PoolEvent[]> {
    await this.init();
    const rows =
      q.after === undefined
        ? await this.sql<EventRow[]>`
            select seq, id, network, treasury, proposal, type, at, data from events
            where network = ${q.network} and treasury = ${q.treasury}
            order by seq desc limit ${q.limit}`
        : await this.sql<EventRow[]>`
            select seq, id, network, treasury, proposal, type, at, data from events
            where network = ${q.network} and treasury = ${q.treasury} and seq > ${q.after}
            order by seq asc limit ${q.limit}`;
    return rows.map(eventOf);
  }

  async eventMark(network: NetworkName, treasury: string): Promise<EventMark> {
    await this.init();
    const rows = await this.sql<{ n: string; top: string }[]>`
      select count(*) as n, coalesce(max(seq), 0) as top from events
      where network = ${network} and treasury = ${treasury}`;
    return { count: Number(rows[0]?.n ?? 0), maxSeq: Number(rows[0]?.top ?? 0) };
  }

  async upsertWebhook(w: NewWebhook, now: number, caps?: WebhookCaps): Promise<WebhookRow> {
    await this.init();
    const events = canonicalJson(w.events);
    const labels = w.labels ? 1 : 0;
    const hostKey = hostKeyOf(w.url);
    // Count and write in one transaction, behind one lock, so two registrations cannot both fit
    // under a cap for one. Registrations are rare, so one lock for all of them costs nothing.
    return this.sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtext('motion-carried-webhooks'))`;
      const found = await tx<{ id: string; status: string }[]>`
        select id, status from webhooks
        where network = ${w.network} and treasury = ${w.treasury} and digest = ${w.digest}`;
      const existing = found[0];
      if (caps) {
        if (!existing) {
          const n = await tx<{ n: string }[]>`
            select count(*) as n from webhooks where network = ${w.network} and treasury = ${w.treasury}`;
          if (Number(n[0]?.n ?? 0) >= caps.perTreasury) {
            throw new WebhookCapReached("treasury", caps.perTreasury);
          }
        }
        if (hostKey !== "" && existing?.status !== "active") {
          const n = await tx<{ n: string }[]>`
            select count(*) as n from webhooks where host_key = ${hostKey} and status = 'active'`;
          if (Number(n[0]?.n ?? 0) >= caps.perHost)
            throw new WebhookCapReached("host", caps.perHost);
        }
      }
      // The failure count is kept: registering again must not be a way to start counting from zero.
      // A hook that was switched off has one failure left, so a receiver that still fails is off again at once.
      const rows = await tx<WebhookDbRow[]>`
        insert into webhooks (id, network, treasury, url, digest, fingerprint, format, events, labels, secret, status, fail_streak, created_at, host_key)
        values (${w.id}, ${w.network}, ${w.treasury}, ${w.url}, ${w.digest}, ${w.fingerprint}, ${w.format}, ${events}, ${labels}, ${w.secret}, 'active', 0, ${now}, ${hostKey})
        on conflict (network, treasury, digest) do update set
          format = excluded.format, events = excluded.events, labels = excluded.labels,
          secret = excluded.secret, status = 'active', reason = null,
          fail_streak = least(webhooks.fail_streak, ${WEBHOOK_DISABLE_AFTER - 1})
        returning *`;
      return webhookOf(rows[0] as WebhookDbRow);
    });
  }

  async useWebhookProof(key: string, now: number, expiresAt: number): Promise<boolean> {
    await this.init();
    await this.sql`delete from webhook_proofs where expires_at < ${now}`;
    const res = await this
      .sql`insert into webhook_proofs (key, expires_at) values (${key}, ${expiresAt}) on conflict (key) do nothing`;
    return res.count === 1;
  }

  async webhooksOf(network: NetworkName, treasury: string): Promise<readonly WebhookRow[]> {
    await this.init();
    const rows = await this.sql<WebhookDbRow[]>`
      select * from webhooks where network = ${network} and treasury = ${treasury}
      order by created_at asc, id asc`;
    return rows.map(webhookOf);
  }

  async getWebhook(id: string): Promise<WebhookRow | undefined> {
    await this.init();
    const rows = await this.sql<WebhookDbRow[]>`select * from webhooks where id = ${id}`;
    return rows[0] ? webhookOf(rows[0]) : undefined;
  }

  async removeWebhook(id: string): Promise<boolean> {
    await this.init();
    return this.sql.begin(async (tx) => {
      await tx`delete from deliveries where webhook = ${id}`;
      const res = await tx`delete from webhooks where id = ${id}`;
      return res.count === 1;
    });
  }

  async claimDeliveries(
    now: number,
    limit: number,
    leaseSeconds: number,
  ): Promise<readonly ClaimedDelivery[]> {
    await this.init();
    return this.sql.begin(async (tx) => {
      const due = await tx<{ id: string; attempts: number; webhook: string; event: string }[]>`
        select d.id as id, d.attempts as attempts, d.webhook as webhook, d.event as event
        from deliveries d join webhooks w on w.id = d.webhook
        where d.status = 'pending' and d.next_at <= ${now} and w.status = 'active'
        order by d.next_at asc, d.id asc
        limit ${limit}
        for update of d skip locked`;
      const out: ClaimedDelivery[] = [];
      for (const d of due) {
        await tx`update deliveries set next_at = ${now + leaseSeconds} where id = ${d.id}`;
        const w = await tx<WebhookDbRow[]>`select * from webhooks where id = ${d.webhook}`;
        const e = await tx<
          EventRow[]
        >`select seq, id, network, treasury, proposal, type, at, data from events where id = ${d.event}`;
        if (!w[0] || !e[0]) {
          await tx`update deliveries set status = 'dead', last_result = 'gone' where id = ${d.id}`;
          continue;
        }
        out.push({
          id: Number(d.id),
          attempts: Number(d.attempts),
          webhook: webhookOf(w[0]),
          event: eventOf(e[0]),
        });
      }
      return out;
    });
  }

  async finishDelivery(id: number, outcome: DeliveryOutcome, now: number): Promise<void> {
    await this.init();
    await this.sql.begin(async (tx) => {
      const d = await tx<{ webhook: string }[]>`select webhook from deliveries where id = ${id}`;
      const hook = d[0]?.webhook;
      if (hook === undefined) return;
      if (outcome.kind === "skip") {
        await tx`update deliveries set status = 'done', last_at = ${now} where id = ${id}`;
        return;
      }
      if (outcome.kind === "defer") {
        // Held back by a send limit: no attempt used, no failure counted against the hook.
        await tx`update deliveries set next_at = ${outcome.at}, last_result = ${outcome.result} where id = ${id}`;
        return;
      }
      if (outcome.kind === "ok") {
        await tx`update deliveries set status = 'done', attempts = attempts + 1, last_at = ${now}, last_result = ${outcome.result} where id = ${id}`;
        await tx`update webhooks set fail_streak = 0, last_at = ${now}, last_ok = 1, last_result = ${outcome.result} where id = ${hook}`;
        return;
      }
      if (outcome.kind === "retry") {
        await tx`update deliveries set attempts = attempts + 1, next_at = ${outcome.at}, last_at = ${now}, last_result = ${outcome.result} where id = ${id}`;
      } else {
        await tx`update deliveries set status = 'dead', attempts = attempts + 1, last_at = ${now}, last_result = ${outcome.result} where id = ${id}`;
      }
      const w = await tx<
        { fail_streak: number }[]
      >`update webhooks set fail_streak = fail_streak + 1, last_at = ${now}, last_ok = 0, last_result = ${outcome.result} where id = ${hook} returning fail_streak`;
      const tooMany = w[0] !== undefined && Number(w[0].fail_streak) >= WEBHOOK_DISABLE_AFTER;
      const reason =
        outcome.kind === "dead" && outcome.disable !== undefined
          ? outcome.disable
          : tooMany
            ? "Deliveries kept failing"
            : undefined;
      if (reason !== undefined) {
        await tx`update webhooks set status = 'disabled', reason = ${reason} where id = ${hook}`;
        await tx`update deliveries set status = 'dead', last_result = 'webhook disabled' where webhook = ${hook} and status = 'pending'`;
      }
    });
  }

  async list(q: ListQuery): Promise<ListPage> {
    await this.init();
    const statuses = q.statuses && q.statuses.length > 0 ? [...q.statuses] : undefined;
    const rows = await this.sql<Row[]>`
      select proposal, proof, version, updated_at, number from proposals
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
      select proposal, proof, version, updated_at, number from proposals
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
      select proposal, proof, version, updated_at, number from proposals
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
    return this.sql.begin(async (tx) => {
      // Events go with their proposal, so the log never outlives what it describes.
      const gone = tx`select id from proposals where open = 0 and approvals = 0 and status in ('expired', 'invalidated') and updated_at < ${time}`;
      await tx`delete from deliveries where event in (select id from events where proposal in (${gone}))`;
      await tx`delete from events where proposal in (${gone})`;
      const res = await tx`delete from proposals where id in (${gone})`;
      // A record that was never tried (its hook was removed or switched off) has no last_at, so its due time dates it.
      await tx`delete from deliveries where status != 'pending' and coalesce(last_at, next_at) < ${time}`;
      return res.count;
    });
  }

  async registerBook(
    reg: BookRegistration,
  ): Promise<{ readonly state: BookState; readonly created: boolean }> {
    await this.init();
    const res = await this
      .sql`insert into books (network, treasury, kind, from_ledger, at_creation, creation_tx, registrant, registered_at)
      values (${reg.network}, ${reg.treasury}, ${reg.kind}, ${reg.fromLedger}, ${reg.atCreation ? 1 : 0}, ${reg.creationTx ?? null}, ${reg.registrant ?? null}, ${reg.registeredAt})
      on conflict do nothing`;
    const created = res.count === 1;
    const existing = await this.getBook(reg.network, reg.treasury);
    return { state: existing ?? emptyState(reg), created };
  }

  async reviseBook(network: NetworkName, treasury: string, rev: BookRevision): Promise<BookState> {
    await this.init();
    await this.sql.begin(async (tx) => {
      const rows = await tx<
        BookRow[]
      >`select * from books where network = ${network} and treasury = ${treasury} for update`;
      const row = rows[0];
      if (!row) throw new Error("This treasury is not registered.");
      const widen = row.kind === "smart" && rev.fromLedger < Number(row.from_ledger);
      const verified = rev.atCreation || stateFromRow(row).registration.atCreation;
      // An earlier start restarts the scan from it; movements already kept are not kept twice.
      await tx`update books set from_ledger = ${widen ? rev.fromLedger : Number(row.from_ledger)},
        at_creation = ${verified ? 1 : 0}, creation_tx = ${rev.creationTx ?? row.creation_tx ?? null},
        through_ledger = ${widen ? 0 : Number(row.through_ledger)}, gaps = ${widen ? "[]" : row.gaps},
        version = version + 1
        where network = ${network} and treasury = ${treasury}`;
    });
    const state = await this.getBook(network, treasury);
    if (!state) throw new Error("This treasury is not registered.");
    return state;
  }

  async countBooksBy(registrant: string): Promise<number> {
    await this.init();
    const rows = await this.sql<
      { n: string }[]
    >`select count(*) as n from books where registrant = ${registrant}`;
    return Number(rows[0]?.n ?? 0);
  }

  async getBook(network: NetworkName, treasury: string): Promise<BookState | undefined> {
    await this.init();
    const rows = await this.sql<
      BookRow[]
    >`select * from books where network = ${network} and treasury = ${treasury}`;
    const row = rows[0];
    return row ? stateFromRow(row) : undefined;
  }

  async listBooks(limit: number): Promise<readonly BookState[]> {
    await this.init();
    const rows = await this.sql<
      BookRow[]
    >`select * from books order by last_sync_at asc, treasury asc limit ${limit}`;
    return rows.map(stateFromRow);
  }

  async countBooks(): Promise<number> {
    await this.init();
    const rows = await this.sql<{ n: string }[]>`select count(*) as n from books`;
    return Number(rows[0]?.n ?? 0);
  }

  async applySync(network: NetworkName, treasury: string, update: SyncUpdate): Promise<BookState> {
    await this.init();
    return this.sql.begin(async (tx) => {
      const rows = await tx<
        BookRow[]
      >`select * from books where network = ${network} and treasury = ${treasury} for update`;
      const row = rows[0];
      if (!row) throw new Error("This treasury is not registered.");
      for (const m of update.movements) {
        await tx`insert into book_movements (network, treasury, id, source, ledger, closed_at, tx_hash, asset, delta, kind, counterparty, muxed_id, token, folded)
          values (${network}, ${treasury}, ${m.id}, ${m.source}, ${m.ledger}, ${m.closedAt}, ${m.txHash}, ${m.asset}, ${m.delta}, ${m.kind}, ${m.counterparty ?? null}, ${m.muxedId ?? null}, ${m.token ?? null}, ${m.folded ?? null})
          on conflict do nothing`;
      }
      const count = await tx<
        { n: string }[]
      >`select count(*) as n from book_movements where network = ${network} and treasury = ${treasury}`;
      const next = applyUpdate(stateFromRow(row), update, Number(count[0]?.n ?? 0));
      await tx`update books set through_ledger = ${next.throughLedger}, cursors = ${JSON.stringify(next.cursors)},
        gaps = ${JSON.stringify(next.gaps)}, authority = ${JSON.stringify(next.authority)},
        unknown_effects = ${JSON.stringify(next.unknownEffects)},
        starts_at_creation = ${next.startsAtCreation === undefined ? null : next.startsAtCreation ? 1 : 0},
        movements = ${next.movements}, last_sync_at = ${next.lastSyncAt}, last_error = ${next.lastError ?? null},
        cross_checks = ${JSON.stringify(next.crossChecks)}, version = ${next.version}
        where network = ${network} and treasury = ${treasury}`;
      return next;
    });
  }

  async movementsOf(
    network: NetworkName,
    treasury: string,
    q: MovementQuery,
  ): Promise<readonly MovementJson[]> {
    await this.init();
    const asset = q.asset ? this.sql`and asset = ${q.asset}` : this.sql``;
    const after = q.after
      ? this
          .sql`and (ledger, id) > (select ledger, id from book_movements where network = ${network} and treasury = ${treasury} and id = ${q.after})`
      : this.sql``;
    const rows = await this.sql<
      MovementRow[]
    >`select * from book_movements where network = ${network} and treasury = ${treasury} ${asset} ${after} order by ledger asc, id asc limit ${q.limit}`;
    return rows.map(movementOf);
  }

  async close(): Promise<void> {
    await this.sql.end({ timeout: 5 });
  }
}
