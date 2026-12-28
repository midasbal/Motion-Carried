import {
  canonicalJson,
  FOLD_PREFIX,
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
  isStale,
  type MovementQuery,
  type SyncUpdate,
  stateFromRow,
} from "@motion-carried/indexer";
import postgres from "postgres";
import {
  accessEvent,
  deriveEvents,
  type EventInfo,
  type NewEvent,
  webhookEvent,
} from "./events.js";
import { hostKeyOf, storedDigestOf } from "./hostkey.js";
import { migrate, type Param, type SchemaDb } from "./schema.js";
import { type SecretBox, sealStored } from "./secret-box.js";
import {
  BookCapReached,
  type BookCaps,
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
  ReadCapReached,
  type ReadTokenCursor,
  type ReadTokenRow,
  StoreConflict,
  type StoredProposal,
  type StoreFootprint,
  type StoreOptions,
  txHashesOf,
  WEBHOOK_DISABLE_AFTER,
  WebhookCapReached,
  type WebhookCaps,
  type WebhookRow,
} from "./store.js";
import {
  EVENT_COLUMN_LIST,
  type EventDbRow,
  eventData,
  eventOf,
  LargestProposal,
  type MovementDbRow,
  movementOf,
  NOTICES_KEPT,
  openWebhook,
  type ProposalDbRow,
  proposalColumnList,
  type ReadTokenDbRow,
  readTokenOf,
  toStored,
  UNSEALABLE,
  unopenedWebhook,
  type WebhookDbRow,
  webhookOf,
} from "./store-rows.js";
import { resealed, unsealedWhere, type WebhookSecretRow } from "./webhook-seal.js";

export interface PostgresStoreOptions extends StoreOptions {
  /** Called with the text of every statement sent to the database (tests and diagnostics). */
  readonly observe?: (query: string) => void;
}

/** The transaction handle `sql.begin` gives its callback. */
type Tx = postgres.TransactionSql;

const paidOf = (p: Proposal): number => (p.chunks.some((c) => c.state === "executed") ? 1 : 0);

/** The key of the per-treasury lock: whoever holds it is the only writer of that treasury's events. */
const treasuryLock = (network: string, treasury: string): string => `${network}|${treasury}`;

/** `?` placeholders (the schema's, shared with SQLite) as Postgres numbers them. */
const numbered = (sql: string): string => {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
};

/** The schema's view of a Postgres transaction. */
function schemaDb(tx: Tx): SchemaDb {
  return {
    dialect: "postgres",
    run: async (sql, ...params) => {
      await tx.unsafe(numbered(sql), params as never[]);
    },
    all: async <T>(sql: string, ...params: Param[]) =>
      (await tx.unsafe(numbered(sql), params as never[])) as unknown as T[],
    columns: async (table) =>
      new Set(
        (
          await tx<{ column_name: string }[]>`
            select column_name from information_schema.columns
            where table_name = ${table} and table_schema = current_schema()`
        ).map((c) => c.column_name),
      ),
  };
}

/**
 * The hosted store: Postgres through the `postgres` client (pure JavaScript, no dependencies, no
 * install script). The same tables and the same compare-and-swap rule as the SQLite store; the
 * schema is made and kept current by schema.ts the first time the store is used.
 */
export class PostgresStore implements PoolStore {
  readonly kind = "postgres";
  private readonly sql: postgres.Sql;
  private readonly largest = new LargestProposal();
  private readonly box: SecretBox | undefined;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private ready: Promise<void> | undefined;

  /** `connections` is the size of the connection pool; an engine that serves one session (the embedded one used in tests) needs 1. */
  constructor(url: string, connections = 5, options: PostgresStoreOptions = {}) {
    this.sql = postgres(url, {
      max: connections,
      idle_timeout: 20,
      onnotice: () => {},
      ...(options.observe
        ? { debug: (_c: number, query: string) => options.observe?.(query) }
        : {}),
    });
    this.box = options.secretBox;
    this.log = options.log ?? (() => {});
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
  }

  private init(): Promise<void> {
    if (this.ready) return this.ready;
    const attempt = (async () => {
      await migrate(
        {
          exclusive: async (fn) => {
            await this.sql.begin(async (tx) => {
              // One process at a time migrates; the others wait, then find nothing left to do.
              await tx`select pg_advisory_xact_lock(hashtext('motion-carried-schema'))`;
              await fn(schemaDb(tx));
            });
          },
        },
        this.now,
        this.log,
      );
      await this.reseal();
    })();
    this.ready = attempt;
    // A failed first connection is not kept for the life of the process: the next call tries again.
    attempt.catch(() => {
      if (this.ready === attempt) this.ready = undefined;
    });
    return attempt;
  }

  /**
   * With a key: seal the webhook values stored before it was set, and replace the plain digest and
   * the plain-hash host key of each hook with keyed ones. With or without a key: no host key keeps
   * a path as text.
   */
  async sealWebhooks(): Promise<number> {
    await this.init();
    return this.reseal();
  }

  private async reseal(): Promise<number> {
    const box = this.box;
    const count = await this.sql.begin(async (tx) => {
      const rows = await tx.unsafe<WebhookSecretRow[]>(
        `select id, url, secret, digest, host_key from webhooks where ${unsealedWhere(box, (x) => `'${x}'`)}`,
      );
      for (const r of rows) {
        const n = resealed(r, box);
        await tx`update webhooks set url = ${n.url}, secret = ${n.secret}, digest = ${n.digest}, host_key = ${n.host_key} where id = ${r.id}`;
      }
      return rows.length;
    });
    if (count > 0) this.log(`database: ${count} webhook rows sealed`);
    return count;
  }

  async get(id: string): Promise<StoredProposal | undefined> {
    await this.init();
    const rows = await this.sql<
      ProposalDbRow[]
    >`select ${this.sql(proposalColumnList())} from proposals where id = ${id}`;
    const row = rows[0];
    return row ? toStored(row) : undefined;
  }

  /**
   * Store the events and queue each new one for every active webhook of its treasury, except
   * `exceptHook`: a hook is not told about its own registration, only the others are.
   */
  private async writeEvents(tx: Tx, events: readonly NewEvent[], exceptHook = ""): Promise<void> {
    for (const e of events) {
      const ins = await tx`
        insert into events (id, network, treasury, proposal, type, at, data)
        values (${e.id}, ${e.network}, ${e.treasury}, ${e.proposal}, ${e.type}, ${e.at}, ${eventData(e)})
        on conflict (id) do nothing`;
      if (ins.count === 1) {
        await tx`
          insert into deliveries (webhook, event, status, attempts, next_at)
          select id, ${e.id}, 'pending', 0, ${e.at} from webhooks
          where network = ${e.network} and treasury = ${e.treasury} and status = 'active' and id != ${exceptHook}`;
      }
    }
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
    this.largest.saw(Buffer.byteLength(body));
    const proof = canonicalJson(entry.proof);
    // The proposal and its events are one transaction: a change is never stored without its events.
    return this.sql.begin(async (tx) => {
      // One writer at a time per treasury, before anything is written. Event numbers (`seq`) are
      // given when a row is inserted but only become visible when its transaction commits; without
      // this lock a transaction that took a lower number could commit after one with a higher
      // number, and a reader that already moved past the higher one would never see it. The lock also
      // keeps two new proposals from taking the same number.
      await tx`select pg_advisory_xact_lock(hashtext(${treasuryLock(p.network, p.treasury)}))`;
      let prev: Proposal | undefined;
      if (expectedVersion === null) {
        // The counter is never behind the numbers in the table, even if an older build, running
        // beside this one during a deploy, numbered a proposal without it.
        const counter = await tx<{ last: number }[]>`
          insert into proposal_counters (network, treasury, last)
          values (${p.network}, ${p.treasury}, 1 + (select coalesce(max(number), 0) from proposals where network = ${p.network} and treasury = ${p.treasury}))
          on conflict (network, treasury) do update set last = greatest(proposal_counters.last,
            (select coalesce(max(number), 0) from proposals where network = ${p.network} and treasury = ${p.treasury})) + 1
          returning last`;
        const res = await tx`
          insert into proposals (id, network, treasury, creator, status, open, created_at, updated_at, version, proposal, proof, paid, number)
          values (${p.id}, ${p.network}, ${p.treasury}, ${p.creator}, ${p.status}, ${open}, ${p.createdAt}, ${entry.updatedAt}, 1, ${body}, ${proof}, ${paidOf(p)}, ${counter[0]?.last ?? 1})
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
            version = version + 1, proposal = ${body}, proof = ${proof}, paid = greatest(paid, ${paidOf(p)})
          where id = ${p.id} and version = ${expectedVersion}`;
        if (res.count !== 1) throw new StoreConflict();
      }
      // The index lists the hashes the proposal carries now, so a hash it no longer has finds nothing.
      if (expectedVersion !== null) await tx`delete from proposal_txs where proposal = ${p.id}`;
      for (const hash of txHashesOf(p)) {
        await tx`insert into proposal_txs (network, hash, proposal) values (${p.network}, ${hash}, ${p.id}) on conflict do nothing`;
      }
      await this.writeEvents(tx, deriveEvents(prev, p, entry.updatedAt, info));
      return expectedVersion === null ? 1 : expectedVersion + 1;
    });
  }

  async listEvents(q: EventQuery): Promise<readonly PoolEvent[]> {
    await this.init();
    const columns = this.sql(EVENT_COLUMN_LIST);
    const rows =
      q.after === undefined
        ? await this.sql<EventDbRow[]>`
            select ${columns} from events
            where network = ${q.network} and treasury = ${q.treasury}
            order by seq desc limit ${q.limit}`
        : await this.sql<EventDbRow[]>`
            select ${columns} from events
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

  /** How many webhooks a treasury has now, and how many of them are active. */
  private async hookCounts(
    tx: Tx,
    network: string,
    treasury: string,
  ): Promise<{ active: number; total: number }> {
    const rows = await tx<{ total: string; active: string }[]>`
      select count(*) as total, count(*) filter (where status = 'active') as active
      from webhooks where network = ${network} and treasury = ${treasury}`;
    return { active: Number(rows[0]?.active ?? 0), total: Number(rows[0]?.total ?? 0) };
  }

  /** How many read tokens of a treasury are neither revoked nor expired at `now`. */
  private async activeTokens(
    tx: Tx,
    network: string,
    treasury: string,
    now: number,
  ): Promise<number> {
    const rows = await tx<{ n: string }[]>`
      select count(*) as n from read_tokens
      where network = ${network} and treasury = ${treasury} and revoked_at is null and expires_at > ${now}`;
    return Number(rows[0]?.n ?? 0);
  }

  async upsertWebhook(
    w: NewWebhook,
    now: number,
    caps?: WebhookCaps,
    by?: string,
  ): Promise<WebhookRow> {
    await this.init();
    const events = canonicalJson(w.events);
    const labels = w.labels ? 1 : 0;
    const hostKey = hostKeyOf(w.url, this.box);
    const digest = storedDigestOf(w.digest, this.box);
    const url = sealStored(this.box, w.url);
    const secret = w.secret === null ? null : sealStored(this.box, w.secret);
    // Count and write in one transaction, behind one lock, so two registrations cannot both fit
    // under a cap for one. Registrations are rare, so one lock for all of them costs nothing. The
    // treasury lock comes first (the same order every writer of events takes them in) because the
    // change is written to that treasury's event log.
    return this.sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtext(${treasuryLock(w.network, w.treasury)}))`;
      await tx`select pg_advisory_xact_lock(hashtext('motion-carried-webhooks'))`;
      const found = await tx<{ id: string; status: string }[]>`
        select id, status from webhooks
        where network = ${w.network} and treasury = ${w.treasury} and digest = ${digest}`;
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
          if (caps.perHostPerTreasury !== undefined) {
            const own = await tx<{ n: string }[]>`
              select count(*) as n from webhooks where host_key = ${hostKey} and status = 'active' and network = ${w.network} and treasury = ${w.treasury}`;
            if (Number(own[0]?.n ?? 0) >= caps.perHostPerTreasury) {
              throw new WebhookCapReached("host-treasury", caps.perHostPerTreasury);
            }
          }
          if (Number(n[0]?.n ?? 0) >= caps.perHost)
            throw new WebhookCapReached("host", caps.perHost);
        }
      }
      // The failure count is kept: registering again must not be a way to start counting from zero.
      // A hook that was switched off has one failure left, so a receiver that still fails is off again at once.
      const rows = await tx<WebhookDbRow[]>`
        insert into webhooks (id, network, treasury, url, digest, fingerprint, format, events, labels, secret, status, fail_streak, created_at, host_key)
        values (${w.id}, ${w.network}, ${w.treasury}, ${url}, ${digest}, ${w.fingerprint}, ${w.format}, ${events}, ${labels}, ${secret}, 'active', 0, ${now}, ${hostKey})
        on conflict (network, treasury, digest) do update set
          format = excluded.format, events = excluded.events, labels = excluded.labels,
          secret = excluded.secret, status = 'active', reason = null,
          fail_streak = least(webhooks.fail_streak, ${WEBHOOK_DISABLE_AFTER - 1}),
          rotated_at = ${now}
        returning *`;
      const row = rows[0] as WebhookDbRow;
      if (by !== undefined) {
        await this.writeEvents(
          tx,
          [
            webhookEvent({
              network: w.network,
              treasury: w.treasury,
              action: "registered",
              by,
              ...(await this.hookCounts(tx, w.network, w.treasury)),
              at: now,
              key: row.id,
            }),
          ],
          row.id,
        );
      }
      return webhookOf(row, this.box);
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
    return rows.map((r) => openWebhook(r, this.box) ?? unopenedWebhook(r));
  }

  async getWebhook(id: string): Promise<WebhookRow | undefined> {
    await this.init();
    const rows = await this.sql<WebhookDbRow[]>`select * from webhooks where id = ${id}`;
    return rows[0] ? (openWebhook(rows[0], this.box) ?? unopenedWebhook(rows[0])) : undefined;
  }

  async removeWebhook(
    id: string,
    change?: { readonly by: string; readonly at: number },
  ): Promise<boolean> {
    await this.init();
    const hook = (
      await this.sql<
        { network: NetworkName; treasury: string }[]
      >`select network, treasury from webhooks where id = ${id}`
    )[0];
    return this.sql.begin(async (tx) => {
      if (hook) {
        await tx`select pg_advisory_xact_lock(hashtext(${treasuryLock(hook.network, hook.treasury)}))`;
      }
      await tx`delete from deliveries where webhook = ${id}`;
      const res = await tx`delete from webhooks where id = ${id}`;
      if (hook && change) {
        await this.writeEvents(tx, [
          webhookEvent({
            ...hook,
            action: "removed",
            by: change.by,
            ...(await this.hookCounts(tx, hook.network, hook.treasury)),
            at: change.at,
            key: id,
          }),
        ]);
      }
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
          EventDbRow[]
        >`select ${this.sql(EVENT_COLUMN_LIST)} from events where id = ${d.event}`;
        if (!w[0] || !e[0]) {
          await tx`update deliveries set status = 'dead', last_result = 'gone' where id = ${d.id}`;
          continue;
        }
        const hook = openWebhook(w[0], this.box);
        if (!hook) {
          // One row sealed with another key must not stop every other delivery: switch it off, say why.
          await tx`update webhooks set status = 'disabled', reason = ${UNSEALABLE} where id = ${d.webhook}`;
          await tx`update deliveries set status = 'dead', last_result = 'webhook disabled' where webhook = ${d.webhook} and status = 'pending'`;
          continue;
        }
        out.push({
          id: Number(d.id),
          attempts: Number(d.attempts),
          webhook: hook,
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

  async isPrivate(network: NetworkName, treasury: string): Promise<boolean> {
    await this.init();
    const rows = await this
      .sql`select 1 from private_treasuries where network = ${network} and treasury = ${treasury}`;
    return rows.length === 1;
  }

  async enablePrivate(
    network: NetworkName,
    treasury: string,
    by: string,
    at: number,
    cap: number,
  ): Promise<boolean> {
    await this.init();
    return this.sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtext(${treasuryLock(network, treasury)}))`;
      // Counting and inserting happen behind one lock, so two requests cannot both fit under a cap for one.
      await tx`select pg_advisory_xact_lock(hashtext('motion-carried-private'))`;
      const res = await tx`
        insert into private_treasuries (network, treasury, enabled_at, enabled_by)
        values (${network}, ${treasury}, ${at}, ${by}) on conflict do nothing`;
      if (res.count === 0) return false;
      const n = await tx<{ n: string }[]>`select count(*) as n from private_treasuries`;
      if (Number(n[0]?.n ?? 0) > cap) throw new ReadCapReached("private", cap);
      await this.writeEvents(tx, [
        accessEvent({
          network,
          treasury,
          action: "on",
          by,
          active: await this.activeTokens(tx, network, treasury, at),
          at,
          key: by,
        }),
      ]);
      return true;
    });
  }

  async disablePrivate(
    network: NetworkName,
    treasury: string,
    at: number,
    by: string,
  ): Promise<boolean> {
    await this.init();
    return this.sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtext(${treasuryLock(network, treasury)}))`;
      await tx`
        update read_tokens set revoked_at = ${at}
        where network = ${network} and treasury = ${treasury} and revoked_at is null`;
      const res = await tx`
        delete from private_treasuries where network = ${network} and treasury = ${treasury}`;
      if (res.count !== 1) return false;
      await this.writeEvents(tx, [
        accessEvent({ network, treasury, action: "off", by, active: 0, at, key: by }),
      ]);
      return true;
    });
  }

  async addReadToken(token: ReadTokenRow, cap: number): Promise<void> {
    await this.init();
    await this.sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtext(${treasuryLock(token.network, token.treasury)}))`;
      await tx`select pg_advisory_xact_lock(hashtext(${`read-tokens|${token.network}|${token.treasury}`}))`;
      const n = await tx<{ n: string }[]>`
        select count(*) as n from read_tokens
        where network = ${token.network} and treasury = ${token.treasury}
          and revoked_at is null and expires_at > ${token.issuedAt}`;
      if (Number(n[0]?.n ?? 0) >= cap) throw new ReadCapReached("tokens", cap);
      await tx`
        insert into read_tokens (id, network, treasury, kind, hash, issuer, issued_at, expires_at)
        values (${token.id}, ${token.network}, ${token.treasury}, ${token.kind}, ${token.hash},
                ${token.issuer}, ${token.issuedAt}, ${token.expiresAt})`;
      await this.writeEvents(tx, [
        accessEvent({
          network: token.network,
          treasury: token.treasury,
          action: "issue",
          by: token.issuer,
          active: await this.activeTokens(tx, token.network, token.treasury, token.issuedAt),
          token: { id: token.id, kind: token.kind },
          at: token.issuedAt,
          key: token.id,
        }),
      ]);
    });
  }

  async getReadToken(id: string): Promise<ReadTokenRow | undefined> {
    await this.init();
    const rows = await this.sql<ReadTokenDbRow[]>`select * from read_tokens where id = ${id}`;
    return rows[0] ? readTokenOf(rows[0]) : undefined;
  }

  async readTokensOf(network: NetworkName, treasury: string): Promise<readonly ReadTokenRow[]> {
    await this.init();
    const rows = await this.sql<ReadTokenDbRow[]>`
      select * from read_tokens where network = ${network} and treasury = ${treasury}
      order by issued_at asc, id asc`;
    return rows.map(readTokenOf);
  }

  async revokeReadToken(id: string, at: number, by?: string): Promise<boolean> {
    await this.init();
    const token = await this.getReadToken(id);
    return this.sql.begin(async (tx) => {
      if (token) {
        await tx`select pg_advisory_xact_lock(hashtext(${treasuryLock(token.network, token.treasury)}))`;
      }
      const res = await tx`
        update read_tokens set revoked_at = ${at} where id = ${id} and revoked_at is null`;
      if (res.count !== 1) return false;
      if (token && by !== undefined) {
        await this.writeEvents(tx, [
          accessEvent({
            network: token.network,
            treasury: token.treasury,
            action: "revoke",
            by,
            active: await this.activeTokens(tx, token.network, token.treasury, at),
            token: { id: token.id, kind: token.kind },
            at,
            key: id,
          }),
        ]);
      }
      return true;
    });
  }

  async activeReadTokens(
    now: number,
    limit: number,
    after?: ReadTokenCursor,
  ): Promise<readonly ReadTokenRow[]> {
    await this.init();
    const rows = after
      ? await this.sql<ReadTokenDbRow[]>`
          select * from read_tokens
          where revoked_at is null and expires_at > ${now}
            and (network, treasury, id) > (${after.network}, ${after.treasury}, ${after.id})
          order by network, treasury, id limit ${limit}`
      : await this.sql<ReadTokenDbRow[]>`
          select * from read_tokens where revoked_at is null and expires_at > ${now}
          order by network, treasury, id limit ${limit}`;
    return rows.map(readTokenOf);
  }

  async purgeReadTokens(time: number): Promise<number> {
    await this.init();
    return (await this.sql`delete from read_tokens where expires_at < ${time}`).count;
  }

  async list(q: ListQuery): Promise<ListPage> {
    await this.init();
    const statuses = q.statuses && q.statuses.length > 0 ? [...q.statuses] : undefined;
    const rows = await this.sql<ProposalDbRow[]>`
      select ${this.sql(proposalColumnList())} from proposals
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

  async countStored(network: NetworkName, treasury: string): Promise<number> {
    await this.init();
    const rows = await this.sql<
      { n: string }[]
    >`select count(*) as n from proposals where network = ${network} and treasury = ${treasury} and paid = 0`;
    return Number(rows[0]?.n ?? 0);
  }

  async countPaid(network: NetworkName, treasury: string): Promise<number> {
    await this.init();
    const rows = await this.sql<
      { n: string }[]
    >`select count(*) as n from proposals where network = ${network} and treasury = ${treasury} and paid = 1`;
    return Number(rows[0]?.n ?? 0);
  }

  async listOpen(limit: number, after?: OpenCursor): Promise<readonly StoredProposal[]> {
    await this.init();
    const rows = await this.sql<ProposalDbRow[]>`
      select ${this.sql(proposalColumnList())} from proposals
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
    const rows = await this.sql<ProposalDbRow[]>`
      select ${this.sql(proposalColumnList("p."))} from proposal_txs t join proposals p on p.id = t.proposal
      where t.network = ${network} and t.hash = ${hash}
      order by p.created_at desc, p.id desc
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

  async footprint(): Promise<StoreFootprint> {
    await this.init();
    const size = await this.sql<
      { bytes: string }[]
    >`select pg_database_size(current_database()) as bytes`;
    const largest = await this.largest.read(async () => {
      const big = await this.sql<
        { bytes: string }[]
      >`select coalesce(max(octet_length(proposal)), 0) as bytes from proposals`;
      return Number(big[0]?.bytes ?? 0);
    });
    return { databaseBytes: Number(size[0]?.bytes ?? 0), largestProposalBytes: largest };
  }

  async pruneEnded(time: number): Promise<number> {
    await this.init();
    return this.sql.begin(async (tx) => {
      // Events and the transaction index go with their proposal, so nothing outlives what it describes.
      const gone = tx`select id from proposals where open = 0 and paid = 0 and status in ('expired', 'invalidated') and updated_at < ${time}`;
      await tx`delete from deliveries where event in (select id from events where proposal in (${gone}))`;
      await tx`delete from events where proposal in (${gone})`;
      await tx`delete from proposal_txs where proposal in (${gone})`;
      const res = await tx`delete from proposals where id in (${gone})`;
      // Notices that belong to no proposal (a hook added or removed, access changed) are kept only
      // while the treasury has a hook or private reads on; anyone's throwaway treasury would
      // otherwise leave them for ever.
      const idle = tx`select id from events where proposal = '' and at < ${time} and not exists (select 1 from webhooks w where w.network = events.network and w.treasury = events.treasury) and not exists (select 1 from private_treasuries x where x.network = events.network and x.treasury = events.treasury)`;
      await tx`delete from deliveries where event in (${idle})`;
      await tx`delete from events where id in (${idle})`;
      // Whatever its flags, a treasury keeps only its newest notices that belong to no proposal.
      const old = tx`select id from events e where e.proposal = '' and (select count(*) from events n where n.proposal = '' and n.network = e.network and n.treasury = e.treasury and n.seq > e.seq) >= ${NOTICES_KEPT}`;
      await tx`delete from deliveries where event in (${old})`;
      await tx`delete from events where id in (${old})`;
      // A record that was never tried (its hook was removed or switched off) has no last_at, so its due time dates it.
      await tx`delete from deliveries where status != 'pending' and coalesce(last_at, next_at) < ${time}`;
      return res.count;
    });
  }

  async registerBook(
    reg: BookRegistration,
    caps?: BookCaps,
  ): Promise<{ readonly state: BookState; readonly created: boolean }> {
    await this.init();
    const created = await this.sql.begin(async (tx) => {
      if (caps) {
        // Counting and inserting happen behind one lock, so two registrations cannot both fit under a cap for one.
        await tx`select pg_advisory_xact_lock(hashtext('motion-carried-books'))`;
        const known =
          await tx`select 1 from books where network = ${reg.network} and treasury = ${reg.treasury}`;
        if (known.count === 0) {
          const all = await tx<{ n: string }[]>`select count(*) as n from books`;
          if (Number(all[0]?.n ?? 0) >= caps.pool) throw new BookCapReached("pool", caps.pool);
          if (caps.open !== undefined && !(reg.atCreation && reg.creationTx)) {
            const open = await tx<
              { n: string }[]
            >`select count(*) as n from books where not (at_creation = 1 and creation_tx is not null)`;
            if (Number(open[0]?.n ?? 0) >= caps.open) throw new BookCapReached("open", caps.open);
          }
          if (reg.registrant !== undefined) {
            const mine = await tx<
              { n: string }[]
            >`select count(*) as n from books where registrant = ${reg.registrant} and last_active_at >= ${caps.activeSince ?? 0}`;
            if (Number(mine[0]?.n ?? 0) >= caps.perRegistrant) {
              throw new BookCapReached("registrant", caps.perRegistrant);
            }
          }
        }
      }
      const res =
        await tx`insert into books (network, treasury, kind, from_ledger, at_creation, creation_tx, registrant, registered_at, last_active_at)
        values (${reg.network}, ${reg.treasury}, ${reg.kind}, ${reg.fromLedger}, ${reg.atCreation ? 1 : 0}, ${reg.creationTx ?? null}, ${reg.registrant ?? null}, ${reg.registeredAt}, ${reg.registeredAt})
        on conflict do nothing`;
      return res.count === 1;
    });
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
      // An earlier start restarts the scan from it. Movements already kept are not kept twice, but the
      // folded rows go: the scan reads those transfers again and folds them under its own grouping.
      let kept = Number(row.movements);
      if (widen) {
        await tx`delete from book_movements where network = ${network} and treasury = ${treasury} and id like ${`${FOLD_PREFIX}%`}`;
        const left = await tx<
          { n: string }[]
        >`select count(*) as n from book_movements where network = ${network} and treasury = ${treasury}`;
        kept = Number(left[0]?.n ?? 0);
      }
      await tx`update books set from_ledger = ${widen ? rev.fromLedger : Number(row.from_ledger)},
        at_creation = ${verified ? 1 : 0}, creation_tx = ${rev.creationTx ?? row.creation_tx ?? null},
        through_ledger = ${widen ? 0 : Number(row.through_ledger)}, gaps = ${widen ? "[]" : row.gaps},
        movements = ${kept},
        version = version + 1
        where network = ${network} and treasury = ${treasury}`;
    });
    const state = await this.getBook(network, treasury);
    if (!state) throw new Error("This treasury is not registered.");
    return state;
  }

  async countBooksBy(registrant: string, activeSince = 0): Promise<number> {
    await this.init();
    const rows = await this.sql<
      { n: string }[]
    >`select count(*) as n from books where registrant = ${registrant} and last_active_at >= ${activeSince}`;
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

  async touchBook(
    network: NetworkName,
    treasury: string,
    now: number,
    gapSeconds: number,
  ): Promise<void> {
    await this.init();
    await this.sql`update books set last_active_at = ${now}
      where network = ${network} and treasury = ${treasury} and last_active_at < ${now - gapSeconds}`;
  }

  async releaseIdleBooks(before: number): Promise<number> {
    await this.init();
    return this.sql.begin(async (tx) => {
      await tx`delete from book_movements where (network, treasury) in
        (select network, treasury from books where last_active_at < ${before} and kind = 'classic')`;
      const res = await tx`delete from books where last_active_at < ${before} and
        (kind = 'classic' or (at_creation = 0 and not exists
          (select 1 from book_movements m where m.network = books.network and m.treasury = books.treasury)))`;
      return res.count;
    });
  }

  async releaseIdle(before: number, now: number): Promise<{ hooks: number; privateReads: number }> {
    await this.init();
    return this.sql.begin(async (tx) => {
      const quiet = tx`select id from webhooks where status != 'active' and coalesce(last_at, created_at) < ${before} and coalesce(rotated_at, created_at) < ${before}`;
      await tx`delete from deliveries where webhook in (${quiet})`;
      const hooks = await tx`delete from webhooks where id in (${quiet})`;
      const empty = tx`select network, treasury from private_treasuries p where enabled_at < ${before}
        and not exists (select 1 from proposals x where x.network = p.network and x.treasury = p.treasury)
        and not exists (select 1 from books b where b.network = p.network and b.treasury = p.treasury)
        and not exists (select 1 from webhooks w where w.network = p.network and w.treasury = p.treasury)
        and not exists (select 1 from read_tokens t where t.network = p.network and t.treasury = p.treasury and t.revoked_at is null and t.expires_at >= ${now})`;
      await tx`delete from read_tokens where (network, treasury) in (${empty})`;
      const slots =
        await tx`delete from private_treasuries where (network, treasury) in (${empty})`;
      return { hooks: hooks.count, privateReads: slots.count };
    });
  }

  async applySync(network: NetworkName, treasury: string, update: SyncUpdate): Promise<BookState> {
    await this.init();
    return this.sql.begin(async (tx) => {
      const rows = await tx<
        BookRow[]
      >`select * from books where network = ${network} and treasury = ${treasury} for update`;
      const row = rows[0];
      if (!row) throw new Error("This treasury is not registered.");
      const current = stateFromRow(row);
      // An update measured against a position the book has left changes nothing, its rows included.
      for (const m of isStale(current, update) ? [] : update.movements) {
        await tx`insert into book_movements (network, treasury, id, source, ledger, closed_at, tx_hash, asset, delta, kind, counterparty, muxed_id, token, folded, bulk)
          values (${network}, ${treasury}, ${m.id}, ${m.source}, ${m.ledger}, ${m.closedAt}, ${m.txHash}, ${m.asset}, ${m.delta}, ${m.kind}, ${m.counterparty ?? null}, ${m.muxedId ?? null}, ${m.token ?? null}, ${m.folded ?? null}, ${m.bulk ? 1 : null})
          on conflict do nothing`;
      }
      const count = await tx<
        { n: string }[]
      >`select count(*) as n from book_movements where network = ${network} and treasury = ${treasury}`;
      const stored = Number(count[0]?.n ?? 0);
      const next = applyUpdate(current, update, stored);
      // A book that got new movements is in use, however long ago anyone read it.
      const active = stored > Number(row.movements) ? update.now : 0;
      await tx`update books set through_ledger = ${next.throughLedger}, cursors = ${JSON.stringify(next.cursors)},
        gaps = ${JSON.stringify(next.gaps)}, authority = ${JSON.stringify(next.authority)},
        unknown_effects = ${JSON.stringify(next.unknownEffects)},
        starts_at_creation = ${next.startsAtCreation === undefined ? null : next.startsAtCreation ? 1 : 0},
        movements = ${next.movements}, last_sync_at = ${next.lastSyncAt}, last_error = ${next.lastError ?? null},
        cross_checks = ${JSON.stringify(next.crossChecks)}, version = ${next.version},
        last_active_at = greatest(last_active_at, ${active})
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
      MovementDbRow[]
    >`select * from book_movements where network = ${network} and treasury = ${treasury} ${asset} ${after} order by ledger asc, id asc limit ${q.limit}`;
    return rows.map(movementOf);
  }

  async close(): Promise<void> {
    await this.sql.end({ timeout: 5 });
  }
}
