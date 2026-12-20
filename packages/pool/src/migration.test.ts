import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { openProposal, type Proposal } from "@motion-carried/core";
import postgres from "postgres";
import { PostgresStore } from "./postgres.js";
import { SCHEMA_VERSION } from "./schema.js";
import { SqliteStore } from "./sqlite.js";
import type { PoolStore } from "./store.js";
import {
  type DeployedProposal,
  deployedInsert,
  deployedStatements,
} from "./test-support/deployed.js";
import { makeWorld, T0, type World } from "./test-support/fixtures.js";
import { startTestPostgres, type TestPostgres } from "./test-support/pgserver.js";

const NET = "testnet" as const;
const DEPLOYED_AT = T0 + 5000;
const HASH = "34".repeat(32);

/** Two proposals of one treasury as the hosted pool stores them: one paid and expired, one still collecting. */
function deployedRows(world: World): DeployedProposal[] {
  const key = world.keys[0];
  if (!key) throw new Error("no key");
  const make = (at: number) => {
    const base = openProposal(world.smartDraft(at).proposal, at);
    return { base, proof: world.proof(base, key) };
  };
  const a = make(T0 + 10);
  const chunk0 = a.base.chunks[0];
  if (!chunk0) throw new Error("no chunk");
  const paid: Proposal = {
    ...a.base,
    status: "expired",
    chunks: [{ ...chunk0, state: "executed", txHash: HASH }],
  };
  const b = make(T0 + 20);
  return [
    { proposal: paid, proof: a.proof, number: 1, txs: ` ${HASH} ` },
    { proposal: b.base, proof: b.proof, number: 2, txs: "" },
  ];
}

const WEBHOOK = (treasury: string) => ({
  sql: "insert into webhooks (id, network, treasury, url, digest, fingerprint, format, events, labels, secret, status, fail_streak, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  values: [
    "wh1",
    NET,
    treasury,
    "https://hooks.example.com/a",
    "d1",
    "hooks.example.com/aaaa",
    "json",
    "[]",
    0,
    "secret-value",
    "active",
    0,
    T0,
  ],
});

const BOOK = (treasury: string) => ({
  sql: "insert into books (network, treasury, kind, from_ledger, at_creation, registered_at) values (?, ?, ?, ?, ?, ?)",
  values: [NET, treasury, "classic", 10, 1, T0],
});

/** What the new code must make of the deployed database, the same for either store. */
async function expectMigrated(
  open: () => Promise<PoolStore>,
  world: World,
  rows: DeployedProposal[],
  versions: () => Promise<number[]>,
): Promise<void> {
  const treasury = rows[0]?.proposal.treasury as string;
  const store = await open();
  try {
    await store.stats();
    assert.deepEqual(
      await versions(),
      Array.from({ length: SCHEMA_VERSION }, (_, i) => i + 1),
    );
    // Nothing is lost.
    assert.equal((await store.stats()).proposals, 2);
    assert.equal((await store.get(rows[0]?.proposal.id as string))?.number, 1);
    // The transaction lookup is filled in from the documents, not from the old text column.
    assert.deepEqual(
      (await store.findByTx(NET, HASH, 5)).map((s) => s.proposal.id),
      [rows[0]?.proposal.id],
    );
    // The paid flag is filled in, so a proposal that paid something outlives retention.
    assert.equal(await store.pruneEnded(Number.MAX_SAFE_INTEGER), 0);
    // Numbers continue where the table left off.
    const key = world.keys[0];
    assert.ok(key);
    const fresh = openProposal(world.smartDraft(T0 + 30).proposal, T0 + 30);
    await store.put({ proposal: fresh, proof: world.proof(fresh, key), updatedAt: T0 + 30 }, null);
    assert.equal((await store.get(fresh.id))?.number, 3);
    // A number is not given twice even when the newest proposal is gone.
    const gone = openProposal(world.smartDraft(T0 + 40).proposal, T0 + 40);
    const ended = { ...gone, status: "expired" as const };
    await store.put({ proposal: ended, proof: world.proof(gone, key), updatedAt: T0 + 40 }, null);
    assert.equal((await store.get(ended.id))?.number, 4);
    assert.equal(await store.pruneEnded(Number.MAX_SAFE_INTEGER), 1);
    const later = openProposal(world.smartDraft(T0 + 50).proposal, T0 + 50);
    await store.put({ proposal: later, proof: world.proof(later, key), updatedAt: T0 + 50 }, null);
    assert.equal(
      (await store.get(later.id))?.number,
      5,
      "a deleted proposal's number is not reused",
    );
    // Books that existed when the step ran start their idle time at the deploy.
    assert.equal(await store.releaseIdleBooks(DEPLOYED_AT), 0);
    assert.equal((await store.getBook(NET, treasury))?.registration.treasury, treasury);
    assert.equal(await store.releaseIdleBooks(DEPLOYED_AT + 1), 1);
    // A webhook stored before the change reads back.
    assert.equal((await store.getWebhook("wh1"))?.url, "https://hooks.example.com/a");
  } finally {
    await store.close();
  }
  // Opening again changes nothing.
  const again = await open();
  try {
    await again.stats();
    assert.deepEqual(
      await versions(),
      Array.from({ length: SCHEMA_VERSION }, (_, i) => i + 1),
    );
  } finally {
    await again.close();
  }
}

test("sqlite: the database a hosted pool already has is migrated in place without loss", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-deployed-"));
  const path = join(dir, "pool.sqlite");
  try {
    const world = makeWorld();
    const rows = deployedRows(world);
    const treasury = rows[0]?.proposal.treasury as string;
    const raw = new DatabaseSync(path);
    for (const s of deployedStatements("sqlite")) raw.exec(s);
    for (const r of rows) {
      const i = deployedInsert(r);
      raw.prepare(i.sql).run(...i.values);
    }
    for (const x of [WEBHOOK(treasury), BOOK(treasury)]) raw.prepare(x.sql).run(...x.values);
    raw.close();
    await expectMigrated(
      async () => new SqliteStore(path, { now: () => DEPLOYED_AT }),
      world,
      rows,
      async () => {
        const db = new DatabaseSync(path);
        try {
          return (
            db.prepare("select version from schema_version order by version").all() as {
              version: number;
            }[]
          ).map((r) => Number(r.version));
        } finally {
          db.close();
        }
      },
    );
    const db = new DatabaseSync(path);
    const columns = (db.prepare("pragma table_info(proposals)").all() as { name: string }[]).map(
      (c) => c.name,
    );
    db.close();
    assert.ok(
      columns.includes("txs") && columns.includes("approvals"),
      "the old columns stay, so a rolled-back build still runs",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

let pg: TestPostgres;
before(async () => {
  pg = await startTestPostgres();
});
after(async () => {
  await pg?.stop();
});

test("postgres: the database a hosted pool already has is migrated in place without loss", async () => {
  await pg.reset();
  const world = makeWorld();
  const rows = deployedRows(world);
  const treasury = rows[0]?.proposal.treasury as string;
  const numbered = (sql: string): string => {
    let i = 0;
    return sql.replace(/\?/g, () => `$${++i}`);
  };
  const sql = postgres(pg.url, { max: 1, onnotice: () => {} });
  try {
    for (const s of deployedStatements("postgres")) await sql.unsafe(s);
    for (const r of rows) {
      const i = deployedInsert(r);
      await sql.unsafe(numbered(i.sql), i.values);
    }
    for (const x of [WEBHOOK(treasury), BOOK(treasury)])
      await sql.unsafe(numbered(x.sql), x.values);
  } finally {
    await sql.end({ timeout: 5 });
  }
  await expectMigrated(
    async () => new PostgresStore(pg.url, 1, { now: () => DEPLOYED_AT }),
    world,
    rows,
    async () => {
      const s = postgres(pg.url, { max: 1, onnotice: () => {} });
      try {
        return (
          await s<{ version: number }[]>`select version from schema_version order by version`
        ).map((r) => Number(r.version));
      } finally {
        await s.end({ timeout: 5 });
      }
    },
  );
});

test("a database made by a newer pool is refused with a plain sentence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-newer-"));
  const path = join(dir, "pool.sqlite");
  try {
    const raw = new DatabaseSync(path);
    raw.exec(
      "create table schema_version (version integer primary key, name text not null, applied_at bigint not null)",
    );
    raw
      .prepare("insert into schema_version values (?, ?, ?)")
      .run(SCHEMA_VERSION + 1, "from the future", 1);
    raw.close();
    const store = new SqliteStore(path);
    await assert.rejects(store.stats(), /newer than this pool understands/);
    await store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
