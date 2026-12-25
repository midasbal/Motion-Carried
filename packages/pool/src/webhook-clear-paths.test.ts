import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import postgres from "postgres";
import { PostgresStore } from "./postgres.js";
import { SecretBox } from "./secret-box.js";
import { SqliteStore } from "./sqlite.js";
import type { PoolStore } from "./store.js";
import { T0 } from "./test-support/fixtures.js";
import { startTestPostgres, type TestPostgres } from "./test-support/pgserver.js";

const NET = "testnet" as const;
const A = "GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR";
const KEY = "ab".repeat(32);

/** The secret part of each receiver's URL: for the shared chat hosts the path is the bearer secret. */
const HOOKS = [
  {
    format: "slack",
    url: "https://hooks.slack.com/services/T0AAAAAAA/B0BBBBBBB/SLACKSECRETPATHxyz123",
  },
  { format: "discord", url: "https://discord.com/api/webhooks/1234567890/DISCORDSECRETPATHxyz456" },
  {
    format: "teams",
    url: "https://acme.webhook.office.com/webhookb2/TEAMSSECRETPATHxyz789/IncomingWebhook/abc",
  },
  { format: "json", url: "https://receiver.example.com/hooks/JSONSECRETPATHxyz000" },
] as const;
const SECRETS = [
  "SLACKSECRETPATHxyz123",
  "DISCORDSECRETPATHxyz456",
  "TEAMSSECRETPATHxyz789",
  "JSONSECRETPATHxyz000",
];

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
const hookOf = (n: number) => {
  const h = HOOKS[n] as (typeof HOOKS)[number];
  return {
    id: String(n).padStart(32, "0"),
    network: NET,
    treasury: A,
    url: h.url,
    digest: sha(h.url),
    fingerprint: `${new URL(h.url).hostname}/tag${n}`,
    format: h.format === "json" ? ("json" as const) : ("slack" as const),
    events: [] as never[],
    labels: false,
    secret: h.format === "json" ? "signing-secret" : null,
  };
};

async function register(store: PoolStore): Promise<void> {
  for (let n = 0; n < HOOKS.length; n++) {
    await store.upsertWebhook(hookOf(n), T0 + n, { perTreasury: 10, perHost: 10 });
  }
}

function check(dump: string): void {
  for (const s of SECRETS) assert.ok(!dump.includes(s), `the path secret ${s} is stored in clear`);
  for (const h of HOOKS) {
    assert.ok(
      !dump.includes(sha(h.url)),
      `the plain digest of ${new URL(h.url).hostname} is stored`,
    );
  }
}

const json = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x));

async function listing(store: PoolStore): Promise<void> {
  const rows = await store.webhooksOf(NET, A);
  assert.equal(rows.length, HOOKS.length);
  for (const r of rows) {
    assert.ok(
      HOOKS.some((h) => h.url === r.url),
      "a hook is read back whole",
    );
    assert.match(r.fingerprint, /^[a-z.]+\/tag\d$/, "it lists with its host and tag");
  }
}

test("sqlite: no column of any table holds a webhook's path or the plain digest of its URL, and the hooks still list", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-paths-"));
  const path = join(dir, "pool.sqlite");
  try {
    const store = new SqliteStore(path, { secretBox: new SecretBox(KEY) });
    await register(store);
    await listing(store);
    await store.close();
    const db = new DatabaseSync(path);
    try {
      const tables = db.prepare("select name from sqlite_master where type = 'table'").all() as {
        name: string;
      }[];
      const dump = tables
        .map((t) => json(db.prepare(`select * from "${t.name}"`).all()))
        .join("\n");
      check(dump);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

let pg: TestPostgres;
before(async () => {
  pg = await startTestPostgres();
});
after(async () => {
  await pg.stop();
});

test("postgres: no column of any table holds a webhook's path or the plain digest of its URL, and the hooks still list", async () => {
  await pg.reset();
  const store = new PostgresStore(pg.url, 1, { secretBox: new SecretBox(KEY) });
  await register(store);
  await listing(store);
  await store.close();
  const sql = postgres(pg.url, { max: 1, onnotice: () => {} });
  try {
    const tables = await sql<
      { tablename: string }[]
    >`select tablename from pg_tables where schemaname = 'public'`;
    const parts: string[] = [];
    for (const t of tables) parts.push(json(await sql.unsafe(`select * from "${t.tablename}"`)));
    check(parts.join("\n"));
  } finally {
    await sql.end({ timeout: 5 });
  }
});

test("sqlite: a database from before the step is rewritten at the next start, and its hooks still deliver and list with their host and tag", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-paths-"));
  const path = join(dir, "pool.sqlite");
  try {
    const first = new SqliteStore(path, { secretBox: new SecretBox(KEY) });
    await register(first);
    await first.close();
    // Put the rows back as the earlier version wrote them: the clear path in host_key, the plain digest.
    const db = new DatabaseSync(path);
    for (let n = 0; n < HOOKS.length; n++) {
      const u = new URL((HOOKS[n] as (typeof HOOKS)[number]).url);
      const shared = n < 3;
      db.prepare("update webhooks set host_key = ?, digest = ? where id = ?").run(
        shared ? `${u.hostname}${u.pathname}` : u.hostname,
        sha(u.toString()),
        hookOf(n).id,
      );
    }
    db.prepare("delete from schema_version where version >= 9").run();
    db.close();
    const again = new SqliteStore(path, { secretBox: new SecretBox(KEY) });
    await listing(again);
    // Registering the same URL again finds the rewritten row instead of making a second one.
    await again.upsertWebhook(hookOf(0), T0 + 99, { perTreasury: 10, perHost: 10 });
    assert.equal((await again.webhooksOf(NET, A)).length, HOOKS.length);
    await again.close();
    const check2 = new DatabaseSync(path);
    try {
      check(json(check2.prepare("select * from webhooks").all()));
    } finally {
      check2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Put the rows back as the earlier version wrote them: the clear path in host_key, the plain digest, no step 9. */
async function backToEarlier(url: string): Promise<void> {
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    for (let n = 0; n < HOOKS.length; n++) {
      const u = new URL((HOOKS[n] as (typeof HOOKS)[number]).url);
      const shared = n < 3;
      await sql`update webhooks set host_key = ${shared ? `${u.hostname}${u.pathname}` : u.hostname}, digest = ${sha(u.toString())} where id = ${hookOf(n).id}`;
    }
    await sql`delete from schema_version where version >= 9`;
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/** One statement batch on its own connection, closed before the next: the test server serves one connection at a time. */
async function onItsOwn<T>(url: string, run: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    return await run(sql);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

test("postgres: a database from before the step is rewritten at the next start, a step that fails half way changes nothing and the next start finishes it", async () => {
  await pg.reset();
  const first = new PostgresStore(pg.url, 1, { secretBox: new SecretBox(KEY) });
  await register(first);
  await first.close();
  await backToEarlier(pg.url);
  // The step fails on its second row: the first row it rewrote and the version it recorded are rolled back.
  await onItsOwn(pg.url, (sql) =>
    sql.unsafe(`
      create function refuse_second() returns trigger as $$
      begin
        if new.id = '${hookOf(1).id}' then raise exception 'refused for the test'; end if;
        return new;
      end $$ language plpgsql;
      create trigger refuse_second before update on webhooks for each row execute function refuse_second();`),
  );
  const failing = new PostgresStore(pg.url, 1, { secretBox: new SecretBox(KEY) });
  await assert.rejects(failing.stats(), /refused for the test/);
  await failing.close();
  const left = await onItsOwn(pg.url, async (sql) => ({
    rows: await sql<{ host_key: string }[]>`select host_key from webhooks order by id`,
    version: await sql<{ v: number }[]>`select max(version) as v from schema_version`,
  }));
  assert.ok(
    left.rows.every((r) => !r.host_key.includes("~")),
    "no row was rewritten",
  );
  assert.equal(Number(left.version[0]?.v), 8, "the step is not recorded");
  await onItsOwn(pg.url, (sql) => sql.unsafe("drop trigger refuse_second on webhooks"));
  // Requests that arrive while the next start is still migrating wait for it and never see a clear row.
  const again = new PostgresStore(pg.url, 1, { secretBox: new SecretBox(KEY) });
  const early = await Promise.all([again.webhooksOf(NET, A), again.webhooksOf(NET, A)]);
  for (const rows of early) assert.equal(rows.length, HOOKS.length);
  await listing(again);
  await again.upsertWebhook(hookOf(0), T0 + 99, { perTreasury: 10, perHost: 10 });
  assert.equal((await again.webhooksOf(NET, A)).length, HOOKS.length);
  await again.close();
  const done = await onItsOwn(pg.url, async (sql) => ({
    hooks: await sql`select * from webhooks`,
    version: await sql<{ v: number }[]>`select max(version) as v from schema_version`,
  }));
  check(json(done.hooks));
  assert.equal(Number(done.version[0]?.v), 9);
  // A start that finds nothing left to do changes nothing, and an older pool refuses a newer database.
  const third = new PostgresStore(pg.url, 1, { secretBox: new SecretBox(KEY) });
  await third.stats();
  await third.close();
  await onItsOwn(
    pg.url,
    (sql) => sql`insert into schema_version (version, name, applied_at) values (99, 'later', 0)`,
  );
  const older = new PostgresStore(pg.url, 1, { secretBox: new SecretBox(KEY) });
  await assert.rejects(older.stats(), /newer than this pool understands/);
  await older.close();
});

/** A row as a build that still keeps the path in the host key writes it, while the new one is already running. */
const oldRow = (n: number): { host_key: string; digest: string } => {
  const u = new URL((HOOKS[n] as (typeof HOOKS)[number]).url);
  return { host_key: `${u.hostname}${u.pathname}`, digest: sha(u.toString()) };
};

test("sqlite: a row an older build writes after the start is sealed by the next look, and each pass logs a count and nothing else", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-paths-"));
  const path = join(dir, "pool.sqlite");
  const lines: string[] = [];
  try {
    const store = new SqliteStore(path, {
      secretBox: new SecretBox(KEY),
      log: (l) => lines.push(l),
    });
    await register(store);
    assert.equal(await store.sealWebhooks(), 0, "nothing to do when every row is current");
    const raw = new DatabaseSync(path);
    try {
      for (const n of [0, 1]) {
        const o = oldRow(n);
        raw
          .prepare("update webhooks set host_key = ?, digest = ? where id = ?")
          .run(o.host_key, o.digest, hookOf(n).id);
      }
      assert.match(json(raw.prepare("select * from webhooks").all()), /SLACKSECRETPATHxyz123/);
    } finally {
      raw.close();
    }
    assert.equal(await store.sealWebhooks(), 2);
    assert.equal(await store.sealWebhooks(), 0, "a second look finds nothing");
    await listing(store);
    await store.close();
    const after2 = new DatabaseSync(path);
    try {
      check(json(after2.prepare("select * from webhooks").all()));
    } finally {
      after2.close();
    }
    const said = lines.join("\n");
    assert.match(said, /schema step 9/);
    assert.match(said, /2 webhook rows sealed/);
    for (const s of SECRETS) assert.ok(!said.includes(s), "a log line names a path");
    assert.ok(!said.includes("https://"), "a log line names a URL");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sqlite: a pool without a key still takes a path out of a host key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-paths-"));
  const path = join(dir, "pool.sqlite");
  try {
    const store = new SqliteStore(path);
    await register(store);
    const raw = new DatabaseSync(path);
    try {
      raw
        .prepare("update webhooks set host_key = ? where id = ?")
        .run(oldRow(0).host_key, hookOf(0).id);
    } finally {
      raw.close();
    }
    assert.equal(await store.sealWebhooks(), 1);
    assert.equal(await store.sealWebhooks(), 0);
    const rows = await store.webhooksOf(NET, A);
    assert.equal(rows.length, HOOKS.length);
    await store.close();
    const after2 = new DatabaseSync(path);
    try {
      const keys = (
        after2.prepare("select host_key from webhooks").all() as { host_key: string }[]
      ).map((r) => r.host_key);
      assert.ok(
        keys.every((k) => !k.includes("/")),
        keys.join(" "),
      );
    } finally {
      after2.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("postgres: a row an older build wrote is sealed when the store opens, logged as a count, and the next look finds nothing", async () => {
  await pg.reset();
  const first = new PostgresStore(pg.url, 1, { secretBox: new SecretBox(KEY) });
  await register(first);
  assert.equal(await first.sealWebhooks(), 0);
  // The test server serves one connection at a time, so the store lets go of its own while the row is put back.
  await first.close();
  const o = oldRow(0);
  await onItsOwn(
    pg.url,
    (sql) =>
      sql`update webhooks set host_key = ${o.host_key}, digest = ${o.digest} where id = ${hookOf(0).id}`,
  );
  const lines: string[] = [];
  const again = new PostgresStore(pg.url, 1, {
    secretBox: new SecretBox(KEY),
    log: (l) => lines.push(l),
  });
  assert.equal(await again.sealWebhooks(), 0, "the start already sealed it");
  await listing(again);
  await again.close();
  const done = await onItsOwn(pg.url, (sql) => sql`select * from webhooks`);
  check(json(done));
  assert.ok(
    lines.some((l) => /^database: 1 webhook rows sealed$/.test(l)),
    lines.join("\n"),
  );
  for (const s of SECRETS) assert.ok(!lines.join("\n").includes(s), "a log line names a path");
});
