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
