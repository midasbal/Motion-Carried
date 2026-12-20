import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { openProposal } from "@motion-carried/core";
import postgres from "postgres";
import { PostgresStore } from "./postgres.js";
import { SqliteStore } from "./sqlite.js";
import type { PoolStore } from "./store.js";
import {
  type DeployedProposal,
  deployedInsert,
  deployedStatements,
} from "./test-support/deployed.js";
import { makeWorld, T0 } from "./test-support/fixtures.js";
import { startTestPostgres, type TestPostgres } from "./test-support/pgserver.js";

/**
 * During a rolling deploy the older build can still be running beside this one for a short while.
 * It numbers a proposal without telling the counter this build keeps; the next number must still be
 * one that was never given.
 */
async function numberedBehindTheCounter(
  open: () => Promise<PoolStore>,
  insertOld: (row: DeployedProposal) => Promise<void>,
): Promise<void> {
  const world = makeWorld();
  const key = world.keys[0];
  assert.ok(key);
  const first = openProposal(world.smartDraft(T0 + 1).proposal, T0 + 1);
  const store = await open();
  await store.put({ proposal: first, proof: world.proof(first, key), updatedAt: T0 + 1 }, null);
  assert.equal((await store.get(first.id))?.number, 1);
  await store.close();

  const old = openProposal(world.smartDraft(T0 + 2).proposal, T0 + 2);
  await insertOld({ proposal: old, proof: world.proof(old, key), number: 20, txs: "" });

  const again = await open();
  try {
    const next = openProposal(world.smartDraft(T0 + 3).proposal, T0 + 3);
    await again.put({ proposal: next, proof: world.proof(next, key), updatedAt: T0 + 3 }, null);
    assert.equal(
      (await again.get(next.id))?.number,
      21,
      "the counter is never behind a number that is in the table",
    );
  } finally {
    await again.close();
  }
}

test("sqlite: a number given by an older build beside this one is not given again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-overlap-"));
  const path = join(dir, "pool.sqlite");
  try {
    const raw = new DatabaseSync(path);
    for (const s of deployedStatements("sqlite")) raw.exec(s);
    raw.close();
    await numberedBehindTheCounter(
      async () => new SqliteStore(path),
      async (row) => {
        const db = new DatabaseSync(path);
        const i = deployedInsert(row);
        db.prepare(i.sql).run(...i.values);
        db.close();
      },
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

test("postgres: a number given by an older build beside this one is not given again", async () => {
  await pg.reset();
  const setup = postgres(pg.url, { max: 1, onnotice: () => {} });
  try {
    for (const s of deployedStatements("postgres")) await setup.unsafe(s);
  } finally {
    await setup.end({ timeout: 5 });
  }
  await numberedBehindTheCounter(
    async () => new PostgresStore(pg.url, 1),
    async (row) => {
      const sql = postgres(pg.url, { max: 1, onnotice: () => {} });
      try {
        const i = deployedInsert(row);
        let n = 0;
        await sql.unsafe(
          i.sql.replace(/\?/g, () => `$${++n}`),
          i.values,
        );
      } finally {
        await sql.end({ timeout: 5 });
      }
    },
  );
});
