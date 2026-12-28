import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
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
  EVENT_COLUMNS,
  type EventDbRow,
  eventData,
  eventOf,
  LargestProposal,
  type MovementDbRow,
  movementOf,
  NOTICES_KEPT,
  openWebhook,
  PROPOSAL_COLUMNS,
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

const paidOf = (p: Proposal): number => (p.chunks.some((c) => c.state === "executed") ? 1 : 0);

/**
 * The local store: one SQLite file (or ":memory:") through Node's built-in node:sqlite, which
 * needs no flag on Node 22.13 or later. Each proposal is one canonical JSON document plus the
 * few columns that are queried. The schema is made and kept current by schema.ts the first time
 * the store is used.
 */
export class SqliteStore implements PoolStore {
  readonly kind = "sqlite";
  private readonly db: DatabaseSync;
  private readonly cache = new Map<string, StatementSync>();
  private readonly largest = new LargestProposal();
  private readonly box: SecretBox | undefined;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private ready: Promise<void> | undefined;

  constructor(path: string, options: StoreOptions = {}) {
    // The folder that holds the database is for this pool alone: nobody else on the machine needs to read it.
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec("pragma journal_mode = wal");
    this.db.exec("pragma synchronous = normal");
    this.box = options.secretBox;
    this.log = options.log ?? (() => {});
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
  }

  /** Make the schema current once, before anything else is read or written. */
  private init(): Promise<void> {
    if (this.ready) return this.ready;
    const attempt = (async () => {
      const db: SchemaDb = {
        dialect: "sqlite",
        run: async (sql, ...params) => {
          this.db.prepare(sql).run(...params);
        },
        all: async <T>(sql: string, ...params: Param[]) =>
          this.db.prepare(sql).all(...params) as unknown as T[],
        columns: async (table) =>
          new Set(
            (this.db.prepare(`pragma table_info(${table})`).all() as { name: string }[]).map(
              (c) => c.name,
            ),
          ),
      };
      await migrate(
        {
          exclusive: async (fn) => {
            this.db.exec("begin immediate");
            try {
              await fn(db);
              this.db.exec("commit");
            } catch (e) {
              this.db.exec("rollback");
              throw e;
            }
          },
        },
        this.now,
        this.log,
      );
      await this.reseal();
    })();
    this.ready = attempt;
    // A migration that was refused is not remembered for the life of the process: the next call tries again.
    attempt.catch(() => {
      if (this.ready === attempt) this.ready = undefined;
    });
    return attempt;
  }

  /**
   * With a key: seal the webhook values stored before it was set, and replace the plain digest and
   * the plain-hash host key of each hook with keyed ones, so a copy of the database confirms
   * nothing about a guessed URL. With or without a key: no host key keeps a path as text.
   */
  async sealWebhooks(): Promise<number> {
    await this.init();
    return this.reseal();
  }

  private async reseal(): Promise<number> {
    const box = this.box;
    const rows = this.db
      .prepare(
        `select id, url, secret, digest, host_key from webhooks where ${unsealedWhere(box, (x) => `'${x}'`)}`,
      )
      .all() as unknown as WebhookSecretRow[];
    for (const r of rows) {
      const n = resealed(r, box);
      this.stmt(
        "update webhooks set url = ?, secret = ?, digest = ?, host_key = ? where id = ?",
      ).run(n.url, n.secret, n.digest, n.host_key, r.id);
    }
    if (rows.length > 0) this.log(`database: ${rows.length} webhook rows sealed`);
    return rows.length;
  }

  private stmt(sql: string): StatementSync {
    let s = this.cache.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.cache.set(sql, s);
    }
    return s;
  }

  /** Run `fn` as one transaction that takes the write lock at once; a failure undoes all of it. */
  private transaction<T>(fn: () => T): T {
    this.db.exec("begin immediate");
    try {
      const out = fn();
      this.db.exec("commit");
      return out;
    } catch (e) {
      this.db.exec("rollback");
      throw e;
    }
  }

  async get(id: string): Promise<StoredProposal | undefined> {
    await this.init();
    const row = this.stmt(`select ${PROPOSAL_COLUMNS} from proposals where id = ?`).get(id) as
      | ProposalDbRow
      | undefined;
    return row ? toStored(row) : undefined;
  }

  /**
   * Store the events and queue each new one for every active webhook of its treasury, except
   * `exceptHook`: a hook is not told about its own registration, only the others are.
   */
  private writeEvents(events: readonly NewEvent[], exceptHook = ""): void {
    for (const e of events) {
      const ins = this.stmt(
        "insert or ignore into events (id, network, treasury, proposal, type, at, data) values (?, ?, ?, ?, ?, ?, ?)",
      ).run(e.id, e.network, e.treasury, e.proposal, e.type, e.at, eventData(e));
      if (Number(ins.changes) === 1) {
        this.stmt(
          "insert into deliveries (webhook, event, status, attempts, next_at) select id, ?, 'pending', 0, ? from webhooks where network = ? and treasury = ? and status = 'active' and id != ?",
        ).run(e.id, e.at, e.network, e.treasury, exceptHook);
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
    return this.transaction(() => {
      let prev: Proposal | undefined;
      if (expectedVersion === null) {
        // A number is issued from a counter that outlives the proposals, so it is never given twice.
        // The counter is never behind the numbers in the table, even if an older build, running
        // beside this one during a deploy, numbered a proposal without it.
        const highest =
          "(select coalesce(max(number), 0) from proposals where network = ? and treasury = ?)";
        const counter = this.stmt(
          `insert into proposal_counters (network, treasury, last) values (?, ?, 1 + ${highest}) on conflict (network, treasury) do update set last = max(last, ${highest}) + 1 returning last`,
        ).get(p.network, p.treasury, p.network, p.treasury, p.network, p.treasury) as {
          last: number;
        };
        try {
          this.stmt(
            "insert into proposals (id, network, treasury, creator, status, open, created_at, updated_at, version, proposal, proof, paid, number) values (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)",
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
            paidOf(p),
            counter.last,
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
          "update proposals set status = ?, open = ?, updated_at = ?, version = version + 1, proposal = ?, proof = ?, paid = max(paid, ?) where id = ? and version = ?",
        ).run(p.status, open, entry.updatedAt, body, proof, paidOf(p), p.id, expectedVersion);
        if (Number(res.changes) !== 1) throw new StoreConflict();
      }
      // The index lists the hashes the proposal carries now, so a hash it no longer has finds nothing.
      if (expectedVersion !== null)
        this.stmt("delete from proposal_txs where proposal = ?").run(p.id);
      for (const hash of txHashesOf(p)) {
        this.stmt(
          "insert into proposal_txs (network, hash, proposal) values (?, ?, ?) on conflict do nothing",
        ).run(p.network, hash, p.id);
      }
      this.writeEvents(deriveEvents(prev, p, entry.updatedAt, info));
      return expectedVersion === null ? 1 : expectedVersion + 1;
    });
  }

  async listEvents(q: EventQuery): Promise<readonly PoolEvent[]> {
    await this.init();
    const rows = (q.after === undefined
      ? this.stmt(
          `select ${EVENT_COLUMNS} from events where network = ? and treasury = ? order by seq desc limit ?`,
        ).all(q.network, q.treasury, q.limit)
      : this.stmt(
          `select ${EVENT_COLUMNS} from events where network = ? and treasury = ? and seq > ? order by seq asc limit ?`,
        ).all(q.network, q.treasury, q.after, q.limit)) as unknown as EventDbRow[];
    return rows.map(eventOf);
  }

  async eventMark(network: NetworkName, treasury: string): Promise<EventMark> {
    await this.init();
    const r = this.stmt(
      "select count(*) as n, coalesce(max(seq), 0) as top from events where network = ? and treasury = ?",
    ).get(network, treasury) as { n: number; top: number };
    return { count: Number(r.n), maxSeq: Number(r.top) };
  }

  /** How many webhooks a treasury has now, and how many of them are active. */
  private hookCounts(network: string, treasury: string): { active: number; total: number } {
    const r = this.stmt(
      "select count(*) as total, coalesce(sum(status = 'active'), 0) as active from webhooks where network = ? and treasury = ?",
    ).get(network, treasury) as { total: number; active: number };
    return { active: Number(r.active), total: Number(r.total) };
  }

  /** How many read tokens of a treasury are neither revoked nor expired at `now`. */
  private activeTokens(network: string, treasury: string, now: number): number {
    const r = this.stmt(
      "select count(*) as n from read_tokens where network = ? and treasury = ? and revoked_at is null and expires_at > ?",
    ).get(network, treasury, now) as { n: number };
    return Number(r.n);
  }

  async upsertWebhook(
    w: NewWebhook,
    now: number,
    caps?: WebhookCaps,
    by?: string,
  ): Promise<WebhookRow> {
    await this.init();
    const hostKey = hostKeyOf(w.url, this.box);
    const digest = storedDigestOf(w.digest, this.box);
    const url = sealStored(this.box, w.url);
    const secret = w.secret === null ? null : sealStored(this.box, w.secret);
    // Count and write in one transaction: two registrations cannot both fit under a cap for one.
    return this.transaction(() => {
      const existing = this.stmt(
        "select id, status from webhooks where network = ? and treasury = ? and digest = ?",
      ).get(w.network, w.treasury, digest) as { id: string; status: string } | undefined;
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
          if (caps.perHostPerTreasury !== undefined) {
            const own = this.stmt(
              "select count(*) as n from webhooks where host_key = ? and status = 'active' and network = ? and treasury = ?",
            ).get(hostKey, w.network, w.treasury) as { n: number };
            if (Number(own.n) >= caps.perHostPerTreasury) {
              throw new WebhookCapReached("host-treasury", caps.perHostPerTreasury);
            }
          }
          if (Number(n.n) >= caps.perHost) throw new WebhookCapReached("host", caps.perHost);
        }
      }
      if (existing) {
        // The failure count is kept: registering again must not be a way to start counting from zero.
        // A hook that was switched off has one failure left, so a receiver that still fails is off again at once.
        this.stmt(
          "update webhooks set format = ?, events = ?, labels = ?, secret = ?, status = 'active', reason = null, fail_streak = min(fail_streak, ?), rotated_at = ? where id = ?",
        ).run(
          w.format,
          canonicalJson(w.events),
          w.labels ? 1 : 0,
          secret,
          WEBHOOK_DISABLE_AFTER - 1,
          now,
          existing.id,
        );
      } else {
        this.stmt(
          "insert into webhooks (id, network, treasury, url, digest, fingerprint, format, events, labels, secret, status, fail_streak, created_at, host_key) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, ?, ?)",
        ).run(
          w.id,
          w.network,
          w.treasury,
          url,
          digest,
          w.fingerprint,
          w.format,
          canonicalJson(w.events),
          w.labels ? 1 : 0,
          secret,
          now,
          hostKey,
        );
      }
      const row = this.stmt(
        "select * from webhooks where network = ? and treasury = ? and digest = ?",
      ).get(w.network, w.treasury, digest) as unknown as WebhookDbRow;
      if (by !== undefined) {
        this.writeEvents(
          [
            webhookEvent({
              network: w.network,
              treasury: w.treasury,
              action: "registered",
              by,
              ...this.hookCounts(w.network, w.treasury),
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
    this.stmt("delete from webhook_proofs where expires_at < ?").run(now);
    const res = this.stmt(
      "insert or ignore into webhook_proofs (key, expires_at) values (?, ?)",
    ).run(key, expiresAt);
    return Number(res.changes) === 1;
  }

  async webhooksOf(network: NetworkName, treasury: string): Promise<readonly WebhookRow[]> {
    await this.init();
    const rows = this.stmt(
      "select * from webhooks where network = ? and treasury = ? order by created_at asc, id asc",
    ).all(network, treasury) as unknown as WebhookDbRow[];
    return rows.map((r) => openWebhook(r, this.box) ?? unopenedWebhook(r));
  }

  async getWebhook(id: string): Promise<WebhookRow | undefined> {
    await this.init();
    const row = this.stmt("select * from webhooks where id = ?").get(id) as
      | WebhookDbRow
      | undefined;
    return row ? (openWebhook(row, this.box) ?? unopenedWebhook(row)) : undefined;
  }

  async removeWebhook(
    id: string,
    change?: { readonly by: string; readonly at: number },
  ): Promise<boolean> {
    await this.init();
    return this.transaction(() => {
      const hook = this.stmt("select network, treasury from webhooks where id = ?").get(id) as
        | { network: NetworkName; treasury: string }
        | undefined;
      this.stmt("delete from deliveries where webhook = ?").run(id);
      const res = this.stmt("delete from webhooks where id = ?").run(id);
      if (hook && change) {
        this.writeEvents([
          webhookEvent({
            ...hook,
            action: "removed",
            by: change.by,
            ...this.hookCounts(hook.network, hook.treasury),
            at: change.at,
            key: id,
          }),
        ]);
      }
      return Number(res.changes) === 1;
    });
  }

  async claimDeliveries(
    now: number,
    limit: number,
    leaseSeconds: number,
  ): Promise<readonly ClaimedDelivery[]> {
    await this.init();
    return this.transaction(() => {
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
        const e = this.stmt(`select ${EVENT_COLUMNS} from events where id = ?`).get(d.event) as
          | EventDbRow
          | undefined;
        if (!w || !e) {
          this.stmt("update deliveries set status = 'dead', last_result = 'gone' where id = ?").run(
            d.id,
          );
          continue;
        }
        const hook = openWebhook(w, this.box);
        if (!hook) {
          // One row sealed with another key must not stop every other delivery: switch it off, say why.
          this.disable(d.webhook, UNSEALABLE);
          continue;
        }
        out.push({
          id: Number(d.id),
          attempts: Number(d.attempts),
          webhook: hook,
          event: eventOf(e),
        });
      }
      return out;
    });
  }

  async finishDelivery(id: number, outcome: DeliveryOutcome, now: number): Promise<void> {
    await this.init();
    this.transaction(() => {
      const d = this.stmt("select webhook from deliveries where id = ?").get(id) as
        | { webhook: string }
        | undefined;
      if (!d) return;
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
    });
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

  async isPrivate(network: NetworkName, treasury: string): Promise<boolean> {
    await this.init();
    return (
      this.stmt("select 1 from private_treasuries where network = ? and treasury = ?").get(
        network,
        treasury,
      ) !== undefined
    );
  }

  async enablePrivate(
    network: NetworkName,
    treasury: string,
    by: string,
    at: number,
    cap: number,
  ): Promise<boolean> {
    await this.init();
    return this.transaction(() => {
      const res = this.stmt(
        "insert or ignore into private_treasuries (network, treasury, enabled_at, enabled_by) values (?, ?, ?, ?)",
      ).run(network, treasury, at, by);
      if (Number(res.changes) === 0) return false;
      const n = this.stmt("select count(*) as n from private_treasuries").get() as { n: number };
      if (Number(n.n) > cap) throw new ReadCapReached("private", cap);
      this.writeEvents([
        accessEvent({
          network,
          treasury,
          action: "on",
          by,
          active: this.activeTokens(network, treasury, at),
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
    return this.transaction(() => {
      this.stmt(
        "update read_tokens set revoked_at = ? where network = ? and treasury = ? and revoked_at is null",
      ).run(at, network, treasury);
      const res = this.stmt(
        "delete from private_treasuries where network = ? and treasury = ?",
      ).run(network, treasury);
      if (Number(res.changes) !== 1) return false;
      this.writeEvents([
        accessEvent({ network, treasury, action: "off", by, active: 0, at, key: by }),
      ]);
      return true;
    });
  }

  async addReadToken(token: ReadTokenRow, cap: number): Promise<void> {
    await this.init();
    this.transaction(() => {
      const n = this.stmt(
        "select count(*) as n from read_tokens where network = ? and treasury = ? and revoked_at is null and expires_at > ?",
      ).get(token.network, token.treasury, token.issuedAt) as { n: number };
      if (Number(n.n) >= cap) throw new ReadCapReached("tokens", cap);
      this.stmt(
        "insert into read_tokens (id, network, treasury, kind, hash, issuer, issued_at, expires_at) values (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        token.id,
        token.network,
        token.treasury,
        token.kind,
        token.hash,
        token.issuer,
        token.issuedAt,
        token.expiresAt,
      );
      this.writeEvents([
        accessEvent({
          network: token.network,
          treasury: token.treasury,
          action: "issue",
          by: token.issuer,
          active: this.activeTokens(token.network, token.treasury, token.issuedAt),
          token: { id: token.id, kind: token.kind },
          at: token.issuedAt,
          key: token.id,
        }),
      ]);
    });
  }

  async getReadToken(id: string): Promise<ReadTokenRow | undefined> {
    await this.init();
    const row = this.stmt("select * from read_tokens where id = ?").get(id) as
      | ReadTokenDbRow
      | undefined;
    return row ? readTokenOf(row) : undefined;
  }

  async readTokensOf(network: NetworkName, treasury: string): Promise<readonly ReadTokenRow[]> {
    await this.init();
    const rows = this.stmt(
      "select * from read_tokens where network = ? and treasury = ? order by issued_at asc, id asc",
    ).all(network, treasury) as unknown as ReadTokenDbRow[];
    return rows.map(readTokenOf);
  }

  async revokeReadToken(id: string, at: number, by?: string): Promise<boolean> {
    await this.init();
    return this.transaction(() => {
      const res = this.stmt(
        "update read_tokens set revoked_at = ? where id = ? and revoked_at is null",
      ).run(at, id);
      if (Number(res.changes) !== 1) return false;
      if (by !== undefined) {
        const t = readTokenOf(
          this.stmt("select * from read_tokens where id = ?").get(id) as unknown as ReadTokenDbRow,
        );
        this.writeEvents([
          accessEvent({
            network: t.network,
            treasury: t.treasury,
            action: "revoke",
            by,
            active: this.activeTokens(t.network, t.treasury, at),
            token: { id: t.id, kind: t.kind },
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
    const rows = this.stmt(
      `select * from read_tokens where revoked_at is null and expires_at > ?
       ${after ? "and (network, treasury, id) > (?, ?, ?)" : ""}
       order by network, treasury, id limit ?`,
    ).all(
      ...(after ? [now, after.network, after.treasury, after.id, limit] : [now, limit]),
    ) as unknown as ReadTokenDbRow[];
    return rows.map(readTokenOf);
  }

  async purgeReadTokens(time: number): Promise<number> {
    await this.init();
    return Number(this.stmt("delete from read_tokens where expires_at < ?").run(time).changes);
  }

  async list(q: ListQuery): Promise<ListPage> {
    await this.init();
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
    const sql = `select ${PROPOSAL_COLUMNS} from proposals where ${where.join(" and ")} order by created_at desc, id desc limit ?`;
    const rows = this.db.prepare(sql).all(...args, q.limit + 1) as unknown as ProposalDbRow[];
    const items = rows.slice(0, q.limit).map(toStored);
    const last = items[items.length - 1];
    return rows.length > q.limit && last
      ? { items, next: { createdAt: last.proposal.createdAt, id: last.proposal.id } }
      : { items };
  }

  async countOpen(network: NetworkName, treasury: string): Promise<number> {
    await this.init();
    const r = this.stmt(
      "select count(*) as n from proposals where network = ? and treasury = ? and open = 1",
    ).get(network, treasury) as { n: number };
    return Number(r.n);
  }

  async countStored(network: NetworkName, treasury: string): Promise<number> {
    await this.init();
    const r = this.stmt(
      "select count(*) as n from proposals where network = ? and treasury = ? and paid = 0",
    ).get(network, treasury) as { n: number };
    return Number(r.n);
  }

  async countPaid(network: NetworkName, treasury: string): Promise<number> {
    await this.init();
    const r = this.stmt(
      "select count(*) as n from proposals where network = ? and treasury = ? and paid = 1",
    ).get(network, treasury) as { n: number };
    return Number(r.n);
  }

  async listOpen(limit: number, after?: OpenCursor): Promise<readonly StoredProposal[]> {
    await this.init();
    const rows = (after
      ? this.stmt(
          `select ${PROPOSAL_COLUMNS} from proposals where open = 1 and (updated_at > ? or (updated_at = ? and id > ?)) order by updated_at asc, id asc limit ?`,
        ).all(after.updatedAt, after.updatedAt, after.id, limit)
      : this.stmt(
          `select ${PROPOSAL_COLUMNS} from proposals where open = 1 order by updated_at asc, id asc limit ?`,
        ).all(limit)) as unknown as ProposalDbRow[];
    return rows.map(toStored);
  }

  async findByTx(
    network: NetworkName,
    hash: string,
    limit: number,
  ): Promise<readonly StoredProposal[]> {
    await this.init();
    const rows = this.stmt(
      `select ${proposalColumnList("p.").join(", ")} from proposal_txs t join proposals p on p.id = t.proposal where t.network = ? and t.hash = ? order by p.created_at desc, p.id desc limit ?`,
    ).all(network, hash, limit) as unknown as ProposalDbRow[];
    return rows.map(toStored);
  }

  async stats(): Promise<{ proposals: number; open: number }> {
    await this.init();
    const r = this.stmt(
      "select count(*) as n, coalesce(sum(open), 0) as o from proposals",
    ).get() as { n: number; o: number };
    return { proposals: Number(r.n), open: Number(r.o) };
  }

  async footprint(): Promise<StoreFootprint> {
    await this.init();
    const size = this.db
      .prepare(
        "select page_count * page_size as bytes from pragma_page_count(), pragma_page_size()",
      )
      .get() as { bytes: number };
    const largest = await this.largest.read(() =>
      Number(
        (
          this.stmt(
            "select coalesce(max(length(cast(proposal as blob))), 0) as bytes from proposals",
          ).get() as { bytes: number }
        ).bytes,
      ),
    );
    return { databaseBytes: Number(size.bytes), largestProposalBytes: largest };
  }

  async pruneEnded(time: number): Promise<number> {
    await this.init();
    return this.transaction(() => {
      const gone =
        "select id from proposals where open = 0 and paid = 0 and status in ('expired', 'invalidated') and updated_at < ?";
      // Events and the transaction index go with their proposal, so nothing outlives what it describes.
      this.stmt(
        `delete from deliveries where event in (select id from events where proposal in (${gone}))`,
      ).run(time);
      this.stmt(`delete from events where proposal in (${gone})`).run(time);
      this.stmt(`delete from proposal_txs where proposal in (${gone})`).run(time);
      const res = this.stmt(`delete from proposals where id in (${gone})`).run(time);
      // Notices that belong to no proposal (a hook added or removed, access changed) are kept only
      // while the treasury has a hook or private reads on; anyone's throwaway treasury would
      // otherwise leave them for ever.
      const idle =
        "select id from events where proposal = '' and at < ? and not exists (select 1 from webhooks w where w.network = events.network and w.treasury = events.treasury) and not exists (select 1 from private_treasuries x where x.network = events.network and x.treasury = events.treasury)";
      this.stmt(`delete from deliveries where event in (${idle})`).run(time);
      this.stmt(`delete from events where id in (${idle})`).run(time);
      // Whatever its flags, a treasury keeps only its newest notices that belong to no proposal.
      const old = `select id from events e where e.proposal = '' and (select count(*) from events n where n.proposal = '' and n.network = e.network and n.treasury = e.treasury and n.seq > e.seq) >= ${NOTICES_KEPT}`;
      this.stmt(`delete from deliveries where event in (${old})`).run();
      this.stmt(`delete from events where id in (${old})`).run();
      // Finished delivery records are kept only as long as proposals are. A record that was never
      // tried (its hook was removed or switched off) has no last_at, so its due time dates it.
      this.stmt(
        "delete from deliveries where status != 'pending' and coalesce(last_at, next_at) < ?",
      ).run(time);
      return Number(res.changes);
    });
  }

  async registerBook(
    reg: BookRegistration,
    caps?: BookCaps,
  ): Promise<{ readonly state: BookState; readonly created: boolean }> {
    await this.init();
    const created = this.transaction(() => {
      if (caps) {
        const known = this.stmt("select 1 as x from books where network = ? and treasury = ?").get(
          reg.network,
          reg.treasury,
        );
        if (!known) {
          const all = this.stmt("select count(*) as n from books").get() as { n: number };
          if (Number(all.n) >= caps.pool) throw new BookCapReached("pool", caps.pool);
          if (caps.open !== undefined && !(reg.atCreation && reg.creationTx)) {
            const open = this.stmt(
              "select count(*) as n from books where not (at_creation = 1 and creation_tx is not null)",
            ).get() as { n: number };
            if (Number(open.n) >= caps.open) throw new BookCapReached("open", caps.open);
          }
          if (reg.registrant !== undefined) {
            const mine = this.stmt(
              "select count(*) as n from books where registrant = ? and last_active_at >= ?",
            ).get(reg.registrant, caps.activeSince ?? 0) as { n: number };
            if (Number(mine.n) >= caps.perRegistrant) {
              throw new BookCapReached("registrant", caps.perRegistrant);
            }
          }
        }
      }
      const res = this.stmt(
        "insert or ignore into books (network, treasury, kind, from_ledger, at_creation, creation_tx, registrant, registered_at, last_active_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        reg.network,
        reg.treasury,
        reg.kind,
        reg.fromLedger,
        reg.atCreation ? 1 : 0,
        reg.creationTx ?? null,
        reg.registrant ?? null,
        reg.registeredAt,
        reg.registeredAt,
      );
      return Number(res.changes) === 1;
    });
    const existing = await this.getBook(reg.network, reg.treasury);
    return { state: existing ?? emptyState(reg), created };
  }

  async reviseBook(network: NetworkName, treasury: string, rev: BookRevision): Promise<BookState> {
    await this.init();
    this.transaction(() => {
      const row = this.stmt("select * from books where network = ? and treasury = ?").get(
        network,
        treasury,
      ) as BookRow | undefined;
      if (!row) throw new Error("This treasury is not registered.");
      const widen = row.kind === "smart" && rev.fromLedger < Number(row.from_ledger);
      // An earlier start restarts the scan from it. Movements already kept are not kept twice, but the
      // folded rows go: the scan reads those transfers again and folds them under its own grouping.
      if (widen) {
        this.stmt(
          "delete from book_movements where network = ? and treasury = ? and id like ?",
        ).run(network, treasury, `${FOLD_PREFIX}%`);
      }
      this.stmt(
        `update books set from_ledger = ?, at_creation = ?, creation_tx = ?${widen ? ", through_ledger = 0, gaps = '[]', movements = (select count(*) from book_movements where network = books.network and treasury = books.treasury)" : ""}, version = version + 1 where network = ? and treasury = ?`,
      ).run(
        widen ? rev.fromLedger : Number(row.from_ledger),
        rev.atCreation || stateFromRow(row).registration.atCreation ? 1 : 0,
        rev.creationTx ?? row.creation_tx ?? null,
        network,
        treasury,
      );
    });
    const state = await this.getBook(network, treasury);
    if (!state) throw new Error("This treasury is not registered.");
    return state;
  }

  async countBooksBy(registrant: string, activeSince = 0): Promise<number> {
    await this.init();
    const row = this.stmt(
      "select count(*) as n from books where registrant = ? and last_active_at >= ?",
    ).get(registrant, activeSince) as { n: number };
    return Number(row.n);
  }

  async getBook(network: NetworkName, treasury: string): Promise<BookState | undefined> {
    await this.init();
    const row = this.stmt("select * from books where network = ? and treasury = ?").get(
      network,
      treasury,
    ) as BookRow | undefined;
    return row ? stateFromRow(row) : undefined;
  }

  async listBooks(limit: number): Promise<readonly BookState[]> {
    await this.init();
    const rows = this.stmt(
      "select * from books order by last_sync_at asc, treasury asc limit ?",
    ).all(limit) as unknown as BookRow[];
    return rows.map(stateFromRow);
  }

  async countBooks(): Promise<number> {
    await this.init();
    const row = this.stmt("select count(*) as n from books").get() as { n: number };
    return Number(row.n);
  }

  async touchBook(
    network: NetworkName,
    treasury: string,
    now: number,
    gapSeconds: number,
  ): Promise<void> {
    await this.init();
    this.stmt(
      "update books set last_active_at = ? where network = ? and treasury = ? and last_active_at < ?",
    ).run(now, network, treasury, now - gapSeconds);
  }

  async releaseIdleBooks(before: number): Promise<number> {
    await this.init();
    return this.transaction(() => {
      this.stmt(
        "delete from book_movements where (network, treasury) in (select network, treasury from books where last_active_at < ? and kind = 'classic')",
      ).run(before);
      const res = this.stmt(
        "delete from books where last_active_at < ? and (kind = 'classic' or (at_creation = 0 and not exists (select 1 from book_movements m where m.network = books.network and m.treasury = books.treasury)))",
      ).run(before);
      return Number(res.changes);
    });
  }

  async releaseIdle(before: number, now: number): Promise<{ hooks: number; privateReads: number }> {
    await this.init();
    return this.transaction(() => {
      const quiet =
        "select id from webhooks where status != 'active' and coalesce(last_at, created_at) < ? and coalesce(rotated_at, created_at) < ?";
      this.stmt(`delete from deliveries where webhook in (${quiet})`).run(before, before);
      const hooks = this.stmt(`delete from webhooks where id in (${quiet})`).run(before, before);
      const empty =
        "select network, treasury from private_treasuries p where enabled_at < ? and not exists (select 1 from proposals x where x.network = p.network and x.treasury = p.treasury) and not exists (select 1 from books b where b.network = p.network and b.treasury = p.treasury) and not exists (select 1 from webhooks w where w.network = p.network and w.treasury = p.treasury) and not exists (select 1 from read_tokens t where t.network = p.network and t.treasury = p.treasury and t.revoked_at is null and t.expires_at >= ?)";
      this.stmt(`delete from read_tokens where (network, treasury) in (${empty})`).run(before, now);
      const slots = this.stmt(
        `delete from private_treasuries where (network, treasury) in (${empty})`,
      ).run(before, now);
      return { hooks: Number(hooks.changes), privateReads: Number(slots.changes) };
    });
  }

  async applySync(network: NetworkName, treasury: string, update: SyncUpdate): Promise<BookState> {
    await this.init();
    return this.transaction(() => {
      const row = this.stmt("select * from books where network = ? and treasury = ?").get(
        network,
        treasury,
      ) as BookRow | undefined;
      if (!row) throw new Error("This treasury is not registered.");
      const insert = this.stmt(
        "insert or ignore into book_movements (network, treasury, id, source, ledger, closed_at, tx_hash, asset, delta, kind, counterparty, muxed_id, token, folded, bulk) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      const current = stateFromRow(row);
      // An update measured against a position the book has left changes nothing, its rows included.
      for (const m of isStale(current, update) ? [] : update.movements) {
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
          m.bulk ? 1 : null,
        );
      }
      const count = this.stmt(
        "select count(*) as n from book_movements where network = ? and treasury = ?",
      ).get(network, treasury) as { n: number };
      const next = applyUpdate(current, update, Number(count.n));
      // A book that got new movements is in use, however long ago anyone read it.
      const active = Number(count.n) > Number(row.movements) ? update.now : null;
      this.stmt(
        "update books set through_ledger = ?, cursors = ?, gaps = ?, authority = ?, unknown_effects = ?, starts_at_creation = ?, movements = ?, last_sync_at = ?, last_error = ?, cross_checks = ?, version = ?, last_active_at = max(last_active_at, coalesce(?, 0)) where network = ? and treasury = ?",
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
        active,
        network,
        treasury,
      );
      return next;
    });
  }

  async movementsOf(
    network: NetworkName,
    treasury: string,
    q: MovementQuery,
  ): Promise<readonly MovementJson[]> {
    await this.init();
    const rows = this.stmt(
      `select * from book_movements where network = ? and treasury = ?${q.asset ? " and asset = ?" : ""}${q.after ? " and (ledger, id) > (select ledger, id from book_movements where network = ? and treasury = ? and id = ?)" : ""} order by ledger asc, id asc limit ?`,
    ).all(
      ...[network, treasury],
      ...(q.asset ? [q.asset] : []),
      ...(q.after ? [network, treasury, q.after] : []),
      q.limit,
    ) as unknown as MovementDbRow[];
    return rows.map(movementOf);
  }

  async close(): Promise<void> {
    this.cache.clear();
    this.db.close();
  }
}
