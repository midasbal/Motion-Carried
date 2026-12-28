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
import {
  type NewWebhook,
  type PoolStore,
  WEBHOOK_DISABLE_AFTER,
  WebhookCapReached,
} from "./store.js";
import { makeWorld, T0, type World } from "./test-support/fixtures.js";
import { startTestPostgres, type TestPostgres } from "./test-support/pgserver.js";

const NET = "testnet" as const;
const NOW = T0 + 10_000;

const hook = (n: number, treasury: string, url?: string): NewWebhook => ({
  id: `${n}`.padStart(32, "0"),
  network: NET,
  treasury,
  url: url ?? `https://hooks${n}.example.com/x`,
  digest: `${n}`.padStart(64, "d"),
  fingerprint: `hooks.example.com/${`${n}`.padStart(10, "0")}`,
  format: "json",
  events: [],
  labels: false,
  secret: `secret${n}`,
});

function entry(world: World, at: number) {
  const p = openProposal(world.smartDraft(at).proposal, at);
  return { proposal: p, proof: world.proof(p, world.keys[0] as never), updatedAt: at };
}

/** The same behaviour is required of every adapter. */
async function contract(store: PoolStore): Promise<void> {
  const world = makeWorld();
  const treasury = entry(world, T0).proposal.treasury;
  const caps = { perTreasury: 3, perHost: 2 };

  // Six registrations at once under a cap of three: exactly three are stored, the rest refused.
  const raced = await Promise.allSettled(
    [1, 2, 3, 4, 5, 6].map((n) => store.upsertWebhook(hook(n, treasury), NOW, caps)),
  );
  assert.equal(raced.filter((r) => r.status === "fulfilled").length, 3);
  for (const r of raced) {
    if (r.status === "rejected") {
      assert.ok(r.reason instanceof WebhookCapReached);
      assert.equal(r.reason.scope, "treasury");
    }
  }
  assert.equal((await store.webhooksOf(NET, treasury)).length, 3);
  // A hook already there can be updated at the cap.
  const stored = (await store.webhooksOf(NET, treasury))[0];
  assert.ok(stored);
  const same = Number(stored.id);
  await store.upsertWebhook(hook(same, treasury), NOW + 1, caps);
}

async function hostCapContract(store: PoolStore): Promise<void> {
  const world = makeWorld();
  const treasury = entry(world, T0).proposal.treasury;
  const caps = { perTreasury: 10, perHost: 2 };
  const at = (n: number, t: string) => hook(n, t, `https://shared.example.com/p${n}`);
  const one = await store.upsertWebhook(at(1, treasury), NOW, caps);
  await store.upsertWebhook(at(2, "CTWO"), NOW, caps);
  await assert.rejects(
    () => store.upsertWebhook(at(3, "CTHREE"), NOW, caps),
    (e: unknown) => e instanceof WebhookCapReached && e.scope === "host",
  );
  await store.upsertWebhook(at(1, treasury), NOW + 1, caps); // already there: fine at the cap
  // A hook that was switched off does not count, and switching it back on counts again.
  await store.put(entry(world, T0 + 1), null);
  const [d] = await store.claimDeliveries(NOW + 5, 5, 60);
  assert.ok(d);
  await store.finishDelivery(d.id, { kind: "dead", result: "http 410", disable: "gone" }, NOW + 6);
  assert.equal((await store.getWebhook(one.id))?.status, "disabled");
  await store.upsertWebhook(at(3, "CTHREE"), NOW + 7, caps);
  await assert.rejects(
    () => store.upsertWebhook(at(1, treasury), NOW + 8, caps),
    (e: unknown) => e instanceof WebhookCapReached && e.scope === "host",
  );
}

async function hostShareContract(store: PoolStore): Promise<void> {
  const world = makeWorld();
  const treasury = entry(world, T0).proposal.treasury;
  const caps = { perTreasury: 10, perHost: 5, perHostPerTreasury: 2 };
  const at = (n: number, t: string) => hook(n, t, `https://shared.example.com/p${n}`);
  await store.upsertWebhook(at(1, treasury), NOW, caps);
  await store.upsertWebhook(at(2, treasury), NOW, caps);
  // One treasury cannot take more than its share of a shared receiver ...
  await assert.rejects(
    () => store.upsertWebhook(at(3, treasury), NOW, caps),
    (e: unknown) => e instanceof WebhookCapReached && e.scope === "host-treasury",
  );
  // ... so other treasuries still find room there.
  await store.upsertWebhook(at(4, "CTWO"), NOW, caps);
  await store.upsertWebhook(at(5, "CTWO"), NOW, caps);
  await store.upsertWebhook(at(6, "CTHREE"), NOW, caps);
}

async function failureCountContract(store: PoolStore): Promise<void> {
  const world = makeWorld();
  const treasury = entry(world, T0).proposal.treasury;
  const first = await store.upsertWebhook(hook(1, treasury), NOW);
  await store.put(entry(world, T0 + 5), null);
  const [d] = await store.claimDeliveries(NOW + 100, 5, 60);
  assert.ok(d);
  for (let i = 0; i < 3; i++) {
    await store.finishDelivery(
      d.id,
      { kind: "retry", at: NOW + 200, result: "http 500" },
      NOW + 150,
    );
  }
  assert.equal((await store.getWebhook(first.id))?.failStreak, 3);
  // Registering again, even with new settings, does not start the count again.
  const again = await store.upsertWebhook({ ...hook(1, treasury), secret: "fresh" }, NOW + 300);
  assert.equal(again.failStreak, 3);
  assert.equal(again.secret, "fresh");
  assert.equal(again.fingerprint, first.fingerprint, "the public name stays");
  // A hook that was switched off comes back with one failure left, not eight.
  for (let i = 0; i < WEBHOOK_DISABLE_AFTER; i++) {
    await store.finishDelivery(d.id, { kind: "retry", at: NOW + 200, result: "x" }, NOW + 400);
  }
  assert.equal((await store.getWebhook(first.id))?.status, "disabled");
  const back = await store.upsertWebhook(hook(1, treasury), NOW + 500);
  assert.equal(back.status, "active");
  assert.equal(back.failStreak, WEBHOOK_DISABLE_AFTER - 1);

  // A delivery put off by a send limit uses no attempt and counts no failure.
  const other = await store.upsertWebhook(hook(2, treasury), NOW + 600);
  await store.put(entry(world, T0 + 9), null);
  const due = (await store.claimDeliveries(NOW + 700, 20, 60)).find(
    (x) => x.webhook.id === other.id,
  );
  assert.ok(due);
  await store.finishDelivery(
    due.id,
    { kind: "defer", at: NOW + 900, result: "waiting" },
    NOW + 700,
  );
  assert.equal((await store.getWebhook(other.id))?.failStreak, 0);
  assert.equal(
    (await store.claimDeliveries(NOW + 899, 20, 60)).filter((x) => x.id === due.id).length,
    0,
  );
  const next = (await store.claimDeliveries(NOW + 900, 20, 60)).find((x) => x.id === due.id);
  assert.equal(next?.attempts, 0);
}

async function proofContract(store: PoolStore): Promise<void> {
  assert.equal(await store.useWebhookProof("k1", 100, 700), true);
  assert.equal(await store.useWebhookProof("k1", 101, 700), false, "a proof works once");
  assert.equal(await store.useWebhookProof("k2", 101, 700), true);
  assert.equal(await store.useWebhookProof("k1", 699, 1300), false, "still inside its window");
  assert.equal(await store.useWebhookProof("k1", 701, 1300), true, "forgotten after its window");
}

async function eventsContract(store: PoolStore): Promise<void> {
  const world = makeWorld();
  const treasury = entry(world, T0).proposal.treasury;
  assert.deepEqual(await store.eventMark(NET, treasury), { count: 0, maxSeq: 0 });
  for (let i = 0; i < 4; i++) await store.put(entry(world, T0 + i), null);
  const mark = await store.eventMark(NET, treasury);
  assert.equal(mark.count, 4);
  const all = await store.listEvents({ network: NET, treasury, limit: 10 });
  assert.equal(mark.maxSeq, all[0]?.seq);
  const page = await store.listEvents({
    network: NET,
    treasury,
    limit: 2,
    after: all[3]?.seq ?? 0,
  });
  assert.deepEqual(
    page.map((e) => e.seq),
    [all[2]?.seq, all[1]?.seq],
    "after a cursor: oldest first",
  );
  assert.deepEqual(
    await store.listEvents({ network: NET, treasury, limit: 5, after: mark.maxSeq }),
    [],
  );
}

function suite(name: string, make: () => Promise<{ store: PoolStore; done: () => Promise<void> }>) {
  for (const [what, fn] of [
    ["the treasury cap is counted and enforced in one step", contract],
    ["the per-host cap counts active hooks across treasuries", hostCapContract],
    ["one treasury cannot fill a shared receiver for everyone", hostShareContract],
    [
      "registering again keeps the failure count; a deferred send costs nothing",
      failureCountContract,
    ],
    ["a proof is recorded once and forgotten after its window", proofContract],
    ["an event cursor pages oldest first, and the mark counts events", eventsContract],
  ] as const) {
    test(`${name}: ${what}`, async () => {
      const { store, done } = await make();
      try {
        await fn(store);
      } finally {
        await done();
      }
    });
  }
}

suite("sqlite store", async () => {
  const store = new SqliteStore(":memory:");
  return { store, done: () => store.close() };
});

let pg: TestPostgres;
before(async () => {
  pg = await startTestPostgres();
});
after(async () => {
  await pg.stop();
});

suite("postgres store", async () => {
  await pg.reset();
  const store = new PostgresStore(pg.url, 1);
  return { store, done: () => store.close() };
});

// ---------------------------------------------------------------- dead rows

/** A hook switched off with a delivery still waiting leaves a dead row that was never tried (no last_at). */
async function leaveNeverTriedRow(store: PoolStore): Promise<void> {
  const world = makeWorld();
  const treasury = entry(world, T0).proposal.treasury;
  await store.upsertWebhook(hook(1, treasury), NOW);
  await store.put(entry(world, T0 + 1), null);
  await store.put(entry(world, T0 + 2), null);
  const [d] = await store.claimDeliveries(NOW + 10, 1, 60);
  assert.ok(d);
  await store.finishDelivery(d.id, { kind: "dead", result: "http 410", disable: "gone" }, NOW + 20);
}

const NEVER_TRIED =
  "select count(*) as n from deliveries where status = 'dead' and last_at is null";

test("sqlite: a delivery row that was never tried is pruned with the finished ones", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-dead-"));
  try {
    const path = join(dir, "pool.sqlite");
    const store = new SqliteStore(path);
    await leaveNeverTriedRow(store);
    await store.close();
    const count = (): number => {
      const raw = new DatabaseSync(path);
      try {
        return Number((raw.prepare(NEVER_TRIED).get() as { n: number }).n);
      } finally {
        raw.close();
      }
    };
    assert.ok(count() >= 1, "the scenario leaves such a row");
    const again = new SqliteStore(path);
    await again.pruneEnded(NOW + 1000);
    await again.close();
    assert.equal(count(), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("postgres: a delivery row that was never tried is pruned with the finished ones", async () => {
  await pg.reset();
  const store = new PostgresStore(pg.url, 1);
  await leaveNeverTriedRow(store);
  await store.close();
  const count = async (): Promise<number> => {
    const sql = postgres(pg.url, { max: 1, onnotice: () => {} });
    try {
      const rows = await sql<
        { n: string }[]
      >`select count(*) as n from deliveries where status = 'dead' and last_at is null`;
      return Number(rows[0]?.n ?? 0);
    } finally {
      await sql.end({ timeout: 5 });
    }
  };
  assert.ok((await count()) >= 1);
  const again = new PostgresStore(pg.url, 1);
  await again.pruneEnded(NOW + 1000);
  await again.close();
  assert.equal(await count(), 0);
});

test("postgres: events that commit out of order change the mark", async () => {
  await pg.reset();
  const world = makeWorld();
  const treasury = entry(world, T0).proposal.treasury;
  const one = new PostgresStore(pg.url, 1);
  await one.put(entry(world, T0 + 1), null);
  await one.put(entry(world, T0 + 2), null);
  const before = await one.eventMark(NET, treasury);
  await one.close();
  const sql = postgres(pg.url, { max: 1, onnotice: () => {} });
  try {
    await sql`insert into events (seq, id, network, treasury, proposal, type, at, data)
      values (0, ${"f".repeat(32)}, ${NET}, ${treasury}, ${"a".repeat(64)}, 'proposal.expired', ${T0}, '{"short":"aaaaaaaa"}')`;
  } finally {
    await sql.end({ timeout: 5 });
  }
  const two = new PostgresStore(pg.url, 1);
  const afterMark = await two.eventMark(NET, treasury);
  await two.close();
  assert.equal(afterMark.maxSeq, before.maxSeq);
  assert.equal(afterMark.count, before.count + 1);
});

// ---------------------------------------------------------------- hooks stored by an older version

const OLD_WEBHOOKS = `create table webhooks (
  id text primary key, network text not null, treasury text not null, url text not null,
  digest text not null, fingerprint text not null, format text not null, events text not null,
  labels integer not null, secret text, status text not null, reason text,
  fail_streak integer not null default 0, created_at integer not null, last_at integer,
  last_ok integer, last_result text, unique (network, treasury, digest))`;
const OLD_INSERT = `insert into webhooks (id, network, treasury, url, digest, fingerprint, format, events, labels, secret, status, fail_streak, created_at) values ('${"1".repeat(32)}', 'testnet', 'CT', 'https://hooks.example.com/guessable', '${"d".repeat(64)}', 'hooks.example.com/dddddddddd', 'json', '[]', 0, 's', 'active', 2, 5)`;

test("sqlite: a hook stored by the older version gets a receiver key and a random public name", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-old-"));
  try {
    const path = join(dir, "pool.sqlite");
    const old = new DatabaseSync(path);
    old.exec(OLD_WEBHOOKS);
    old.exec(OLD_INSERT);
    old.close();
    const store = new SqliteStore(path);
    const w = await store.getWebhook("1".repeat(32));
    assert.match(w?.fingerprint ?? "", /^hooks\.example\.com\/[0-9a-f]{10}$/);
    assert.notEqual(
      w?.fingerprint,
      "hooks.example.com/dddddddddd",
      "no longer derived from the URL",
    );
    assert.equal(w?.failStreak, 2);
    // It counts against its host's cap.
    await assert.rejects(
      () =>
        store.upsertWebhook(hook(7, "CU", "https://hooks.example.com/other"), NOW, {
          perTreasury: 5,
          perHost: 1,
        }),
      (e: unknown) => e instanceof WebhookCapReached && e.scope === "host",
    );
    await store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("postgres: a hook stored by the older version gets a receiver key and a random public name", async () => {
  await pg.reset();
  const sql = postgres(pg.url, { max: 1, onnotice: () => {} });
  try {
    await sql.unsafe(OLD_WEBHOOKS.replace(/integer not null/g, "bigint not null"));
    await sql.unsafe(OLD_INSERT);
  } finally {
    await sql.end({ timeout: 5 });
  }
  const store = new PostgresStore(pg.url, 1);
  const w = await store.getWebhook("1".repeat(32));
  assert.match(w?.fingerprint ?? "", /^hooks\.example\.com\/[0-9a-f]{10}$/);
  assert.notEqual(w?.fingerprint, "hooks.example.com/dddddddddd");
  await assert.rejects(
    () =>
      store.upsertWebhook(hook(7, "CU", "https://hooks.example.com/other"), NOW, {
        perTreasury: 5,
        perHost: 1,
      }),
    (e: unknown) => e instanceof WebhookCapReached && e.scope === "host",
  );
  await store.close();
});
