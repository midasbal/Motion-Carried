import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { canonicalJson, openProposal, type Proposal } from "@motion-carried/core";
import postgres from "postgres";
import { PostgresStore } from "./postgres.js";
import { SqliteStore } from "./sqlite.js";
import {
  type PoolStore,
  ReadCapReached,
  type ReadTokenRow,
  StoreConflict,
  WEBHOOK_DISABLE_AFTER,
} from "./store.js";
import { makeWorld, T0, type World } from "./test-support/fixtures.js";
import { startTestPostgres, type TestPostgres } from "./test-support/pgserver.js";

function entry(world: World, at: number, status?: Proposal["status"]) {
  const base = openProposal(world.smartDraft(at).proposal, at);
  const key = world.keys[0];
  if (!key) throw new Error("no key");
  return {
    proposal: status ? { ...base, status } : base,
    proof: world.proof(base, key),
    updatedAt: at,
  };
}

/** The same behaviour is required of every adapter. */
async function proposalsContract(store: PoolStore): Promise<void> {
  const world = makeWorld();
  {
    const one = entry(world, T0);
    assert.equal(await store.get(one.proposal.id), undefined);
    assert.equal(await store.put(one, null), 1);
    const got = await store.get(one.proposal.id);
    assert.equal(got?.version, 1);
    assert.equal(got?.proposal.id, one.proposal.id);
    assert.deepEqual(got?.proof, one.proof);
    await assert.rejects(
      () => store.put(one, null),
      StoreConflict,
      "a stored id cannot be inserted twice",
    );
    assert.equal(await store.put({ ...one, updatedAt: T0 + 1 }, 1), 2);
    await assert.rejects(
      () => store.put({ ...one, updatedAt: T0 + 2 }, 1),
      StoreConflict,
      "a stale version loses",
    );
    await assert.rejects(
      () => store.put(entry(world, T0 + 50), 3),
      StoreConflict,
      "a missing id cannot be updated",
    );

    for (let i = 1; i <= 4; i++) await store.put(entry(world, T0 + i * 10), null);
    const treasury = one.proposal.treasury;
    // The pool numbers a treasury's proposals 1, 2, 3 in the order it stored them; an update keeps the number.
    assert.equal((await store.get(one.proposal.id))?.number, 1);
    const numbers = (await store.list({ network: "testnet", treasury, limit: 10 })).items.map(
      (s) => s.number,
    );
    assert.deepEqual(numbers, [5, 4, 3, 2, 1]);
    const all = await store.list({ network: "testnet", treasury, limit: 10 });
    assert.deepEqual(
      all.items.map((s) => s.proposal.createdAt),
      [T0 + 40, T0 + 30, T0 + 20, T0 + 10, T0],
    );
    const p1 = await store.list({ network: "testnet", treasury, limit: 2 });
    assert.equal(p1.items.length, 2);
    assert.ok(p1.next);
    const p2 = await store.list({
      network: "testnet",
      treasury,
      limit: 2,
      ...(p1.next ? { cursor: p1.next } : {}),
    });
    assert.deepEqual(
      p2.items.map((s) => s.proposal.createdAt),
      [T0 + 20, T0 + 10],
    );
    const p3 = await store.list({
      network: "testnet",
      treasury,
      limit: 2,
      ...(p2.next ? { cursor: p2.next } : {}),
    });
    assert.deepEqual(
      p3.items.map((s) => s.proposal.createdAt),
      [T0],
    );
    assert.equal(p3.next, undefined);
    assert.equal((await store.list({ network: "mainnet", treasury, limit: 10 })).items.length, 0);
    assert.equal(
      (await store.list({ network: "testnet", treasury, limit: 10, statuses: ["executed"] })).items
        .length,
      0,
    );
    assert.equal(
      (
        await store.list({
          network: "testnet",
          treasury,
          limit: 10,
          statuses: ["collecting", "ready"],
        })
      ).items.length,
      5,
    );

    assert.equal(await store.countOpen("testnet", treasury), 5);
    const done = entry(world, T0 + 100, "executed");
    await store.put(done, null);
    assert.equal(await store.countOpen("testnet", treasury), 5);
    assert.deepEqual(await store.stats(), { proposals: 6, open: 5 });
    const open = await store.listOpen(3);
    assert.equal(open.length, 3);
    assert.ok(open.every((s) => s.proposal.status === "collecting"));
    // The sweep pages through every open row, oldest update first, whatever the page size.
    const seen: string[] = [];
    let after: { updatedAt: number; id: string } | undefined;
    for (;;) {
      const page = await store.listOpen(2, after);
      if (page.length === 0) break;
      seen.push(...page.map((s) => s.proposal.id));
      const last = page[page.length - 1];
      if (!last) break;
      after = { updatedAt: last.updatedAt, id: last.proposal.id };
    }
    assert.equal(seen.length, 5);
    assert.equal(new Set(seen).size, 5, "no row twice, none skipped");

    // Retention: a proposal that ended without paying anything is pruned, approved or not; one
    // that paid something stays as the record of it.
    const lonely = entry(world, T0 + 200, "expired");
    const approved = entry(world, T0 + 205, "expired");
    const approvedEnded = {
      ...approved,
      proposal: { ...approved.proposal, approvals: [{ chunk: 0, signer: "x" }] as never },
    };
    const paidBase = entry(world, T0 + 210, "expired");
    const kept = {
      ...paidBase,
      proposal: {
        ...paidBase.proposal,
        chunks: paidBase.proposal.chunks.map((c, i) =>
          i === 0 ? { ...c, state: "executed" as const } : c,
        ),
      },
    };
    await store.put(lonely, null);
    await store.put(approvedEnded, null);
    await store.put(kept, null);
    assert.equal(await store.pruneEnded(T0 + 100), 0, "not older than the cutoff");
    assert.equal(await store.pruneEnded(Number.MAX_SAFE_INTEGER), 2);
    assert.equal(await store.get(lonely.proposal.id), undefined);
    assert.equal(
      await store.get(approvedEnded.proposal.id),
      undefined,
      "approval does not keep it",
    );
    assert.ok(await store.get(kept.proposal.id), "a proposal that paid something is kept");
    assert.ok(await store.get(done.proposal.id), "an executed proposal is kept");
    assert.equal((await store.stats()).proposals, 7);

    // Lookup by transaction hash, for sent and for classic chunks.
    const base = entry(world, T0 + 300);
    const chunk0 = base.proposal.chunks[0];
    if (!chunk0) throw new Error("no chunk");
    const withTx = {
      ...base,
      proposal: {
        ...base.proposal,
        chunks: [{ ...chunk0, state: "submitted" as const, txHash: "ab".repeat(32) }],
      },
    };
    await store.put(withTx, null);
    const found = await store.findByTx("testnet", "ab".repeat(32), 5);
    assert.deepEqual(
      found.map((s) => s.proposal.id),
      [withTx.proposal.id],
    );
    assert.equal((await store.findByTx("mainnet", "ab".repeat(32), 5)).length, 0);
    assert.equal((await store.findByTx("testnet", "cd".repeat(32), 5)).length, 0);
    // The lookup follows the proposal as it changes: a new hash is found, the old one is not.
    const next = {
      ...withTx,
      proposal: {
        ...withTx.proposal,
        chunks: [{ ...chunk0, state: "executed" as const, txHash: "ef".repeat(32) }],
      },
    };
    await store.put(next, 1);
    assert.equal((await store.findByTx("testnet", "ab".repeat(32), 5)).length, 0);
    assert.equal((await store.findByTx("testnet", "ef".repeat(32), 5)).length, 1);
  }
}

// ---------------------------------------------------------------- events

const NET = "testnet" as const;
const approvalRecord = (signer: string, createdAt: number) =>
  ({ chunk: 0, signer, data: { scheme: "classic", signature: {} }, createdAt }) as never;

async function eventsContract(store: PoolStore): Promise<void> {
  const world = makeWorld();
  const base = entry(world, T0);
  const { treasury, id } = base.proposal;
  const types = async (): Promise<string[]> =>
    (await store.listEvents({ network: NET, treasury, limit: 50 })).map((e) => e.type).reverse();

  // A new proposal writes its event in the same transaction; a lost insert writes nothing.
  assert.equal(await store.put(base, null, { need: 2, ledger: 500 }), 1);
  assert.deepEqual(await types(), ["proposal.created"]);
  await assert.rejects(() => store.put(base, null), StoreConflict);
  assert.deepEqual(await types(), ["proposal.created"], "a conflict leaves no event behind");

  // Sweep-style and route-style updates: approvals, then ready, then paid.
  const approved: Proposal = {
    ...base.proposal,
    approvals: [approvalRecord("s1", T0 + 1), approvalRecord("s2", T0 + 2)],
    status: "ready",
    history: [
      ...base.proposal.history,
      { at: T0 + 2, from: "collecting", to: "ready", event: "revalidate", note: "ok" },
    ],
  };
  assert.equal(
    await store.put({ ...base, proposal: approved, updatedAt: T0 + 2 }, 1, { need: 2 }),
    2,
  );
  assert.deepEqual(await types(), [
    "proposal.created",
    "approval.added",
    "approval.added",
    "proposal.ready",
  ]);
  await assert.rejects(
    () => store.put({ ...base, proposal: approved, updatedAt: T0 + 3 }, 1, { need: 2 }),
    StoreConflict,
  );
  assert.equal((await types()).length, 4, "a stale write leaves no event behind");
  // A write that changes nothing in the proposal's story writes no event.
  assert.equal(await store.put({ ...base, proposal: approved, updatedAt: T0 + 4 }, 2), 3);
  assert.equal((await types()).length, 4);

  const chunk0 = approved.chunks[0];
  assert.ok(chunk0);
  const paid: Proposal = {
    ...approved,
    chunks: [{ ...chunk0, state: "executed", txHash: "ab".repeat(32), ledger: 77 }],
    status: "executed",
    history: [
      ...approved.history,
      { at: T0 + 5, from: "ready", to: "executed", event: "settle", note: "paid" },
    ],
  };
  await store.put({ ...base, proposal: paid, updatedAt: T0 + 5 }, 3);
  const log = await store.listEvents({ network: NET, treasury, limit: 50 });
  assert.equal(log[0]?.type, "proposal.executed");
  assert.equal(log[0]?.tx, "ab".repeat(32));
  assert.equal(log[0]?.ledger, 77);
  assert.equal(log[0]?.proposal, id);
  assert.deepEqual(log[0]?.chunks, { done: 1, total: 1 });
  const added = log.filter((e) => e.type === "approval.added").reverse();
  assert.deepEqual(
    added.map((e) => e.approvals),
    [
      { have: 1, need: 2 },
      { have: 2, need: 2 },
    ],
  );
  // Cursor: newest first, strictly decreasing sequence numbers, a limit is honoured, ids are unique.
  const seqs = log.map((e) => e.seq);
  assert.deepEqual(
    seqs,
    [...seqs].sort((x, y) => y - x),
  );
  assert.equal(new Set(seqs).size, seqs.length);
  assert.equal(new Set(log.map((e) => e.id)).size, log.length);
  const two = await store.listEvents({ network: NET, treasury, limit: 2 });
  assert.deepEqual(
    two.map((e) => e.seq),
    seqs.slice(0, 2),
  );
  assert.deepEqual(await store.listEvents({ network: "mainnet", treasury, limit: 5 }), []);
  assert.deepEqual(await store.listEvents({ network: NET, treasury: "CNOPE", limit: 5 }), []);

  // Import: a proposal that arrives with approvals and a paid chunk is one created event.
  const imported = entry(world, T0 + 60);
  const arrived: Proposal = {
    ...imported.proposal,
    approvals: [approvalRecord("s1", T0 + 61), approvalRecord("s2", T0 + 62)],
  };
  await store.put({ ...imported, proposal: arrived }, null, { need: 2 });
  const importedEvents = (await store.listEvents({ network: NET, treasury, limit: 50 })).filter(
    (e) => e.proposal === arrived.id,
  );
  assert.deepEqual(
    importedEvents.map((e) => [e.type, e.approvals]),
    [["proposal.created", { have: 2, need: 2 }]],
  );

  // Two writers race on one version: one wins, one loses, and the events are written once.
  const racing = entry(world, T0 + 90);
  await store.put(racing, null);
  const step = (n: number): Proposal => ({
    ...racing.proposal,
    approvals: [approvalRecord(`r${n}`, T0 + 91)],
  });
  const results = await Promise.allSettled([
    store.put({ ...racing, proposal: step(1), updatedAt: T0 + 91 }, 1),
    store.put({ ...racing, proposal: step(2), updatedAt: T0 + 91 }, 1),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(
    results.filter((r) => r.status === "rejected" && r.reason instanceof StoreConflict).length,
    1,
  );
  const raced = (await store.listEvents({ network: NET, treasury, limit: 100 })).filter(
    (e) => e.proposal === racing.proposal.id,
  );
  assert.deepEqual(raced.map((e) => e.type).reverse(), ["proposal.created", "approval.added"]);
}

// ---------------------------------------------------------------- webhooks and deliveries

const hook = (n: number, treasury: string, extra: Record<string, unknown> = {}) => ({
  id: `${n}`.padStart(32, "0"),
  network: NET,
  treasury,
  url: `https://hooks.example.com/${n}`,
  digest: `${n}`.padStart(64, "d"),
  fingerprint: `hooks.example.com/${n}`,
  format: "json" as const,
  events: [] as never[],
  labels: false,
  secret: `secret${n}`,
  ...extra,
});

async function webhooksContract(store: PoolStore): Promise<void> {
  const world = makeWorld();
  const p = entry(world, T0);
  const treasury = p.proposal.treasury;
  const NOW = T0 + 10_000;

  // Register, list, get, re-register, remove.
  const first = await store.upsertWebhook(hook(1, treasury), NOW);
  assert.equal(first.status, "active");
  assert.equal(first.failStreak, 0);
  assert.equal(first.createdAt, NOW);
  assert.equal(first.secret, "secret1");
  await store.upsertWebhook(
    hook(2, treasury, {
      format: "discord",
      secret: null,
      labels: true,
      events: ["proposal.ready"],
    }),
    NOW + 1,
  );
  const listed = await store.webhooksOf(NET, treasury);
  assert.deepEqual(
    listed.map((w) => w.id),
    [hook(1, treasury).id, hook(2, treasury).id],
  );
  assert.deepEqual(listed[1]?.events, ["proposal.ready"]);
  assert.equal(listed[1]?.labels, true);
  assert.equal(listed[1]?.secret, null);
  assert.equal((await store.getWebhook(first.id))?.url, "https://hooks.example.com/1");
  assert.equal(await store.getWebhook("f".repeat(32)), undefined);
  assert.deepEqual(await store.webhooksOf(NET, "COTHER"), []);

  // Events written after a registration queue one delivery per active hook; earlier events do not.
  await store.put(p, null);
  const before = await store.claimDeliveries(NOW, 50, 60);
  assert.equal(before.length, 2, "one created event, two hooks");
  assert.deepEqual(
    before.map((d) => d.event.type),
    ["proposal.created", "proposal.created"],
  );
  assert.equal(before[0]?.webhook.id, first.id);
  assert.equal(before[0]?.attempts, 0);

  // A claim is held for 60 seconds: nobody else gets those deliveries, then they come back.
  const [d1, d2] = before;
  assert.ok(d1 && d2);
  assert.deepEqual(await store.claimDeliveries(NOW + 30, 50, 60), []);
  assert.equal((await store.claimDeliveries(NOW + 61, 50, 60)).length, 2);

  // Two claimers at once never get the same delivery.
  const raced = await Promise.all([
    store.claimDeliveries(NOW + 200, 50, 60),
    store.claimDeliveries(NOW + 200, 50, 60),
  ]);
  const ids = raced.flat().map((d) => d.id);
  assert.equal(ids.length, 2);
  assert.equal(new Set(ids).size, 2);

  // Outcomes: ok finishes and clears the streak; retry schedules; skip finishes quietly.
  // The subscription filter belongs to the deliverer, which answers skip; the store only queues.
  await store.finishDelivery(d2.id, { kind: "skip" }, NOW + 299);
  await store.finishDelivery(
    d1.id,
    { kind: "retry", at: NOW + 1000, result: "http 500" },
    NOW + 300,
  );
  let w1 = await store.getWebhook(first.id);
  assert.equal(w1?.failStreak, 1);
  assert.equal(w1?.lastOk, false);
  assert.equal(w1?.lastResult, "http 500");
  assert.deepEqual(
    await store.claimDeliveries(NOW + 999, 50, 60),
    [],
    "not due before the retry time",
  );
  const again = await store.claimDeliveries(NOW + 1000, 50, 60);
  assert.deepEqual(
    again.map((d) => [d.id, d.attempts]),
    [[d1.id, 1]],
  );
  await store.finishDelivery(d1.id, { kind: "ok", result: "http 204" }, NOW + 1001);
  w1 = await store.getWebhook(first.id);
  assert.equal(w1?.failStreak, 0);
  assert.equal(w1?.lastOk, true);
  assert.equal(w1?.lastAt, NOW + 1001);
  assert.deepEqual(await store.claimDeliveries(NOW + 100_000, 50, 60), [], "finished is finished");

  // Eight failures in a row disable the hook and cancel what is queued for it.
  const next = entry(world, T0 + 10);
  await store.put(next, null);
  let claimed = await store.claimDeliveries(NOW + 200_000, 50, 60);
  const mine = claimed.find((d) => d.webhook.id === first.id);
  assert.ok(mine);
  for (let i = 0; i < WEBHOOK_DISABLE_AFTER; i++) {
    const last = i === WEBHOOK_DISABLE_AFTER - 1;
    await store.finishDelivery(
      mine.id,
      last
        ? { kind: "dead", result: "http 500; gave up" }
        : { kind: "retry", at: NOW + 200_001, result: "http 500" },
      NOW + 200_002,
    );
  }
  const off = await store.getWebhook(first.id);
  assert.equal(off?.status, "disabled");
  assert.match(off?.reason ?? "", /kept failing/);
  await store.put(entry(world, T0 + 20), null);
  claimed = await store.claimDeliveries(NOW + 300_000, 50, 60);
  assert.ok(
    claimed.every((d) => d.webhook.id !== first.id),
    "a disabled hook gets nothing new",
  );

  // Registering the same URL again is the same hook: active again, settings and secret replaced.
  const back = await store.upsertWebhook(
    hook(1, treasury, { secret: "fresh", format: "slack", id: "9".repeat(32) }),
    NOW + 400_000,
  );
  assert.equal(back.id, first.id);
  assert.equal(back.status, "active");
  assert.equal(
    back.failStreak,
    WEBHOOK_DISABLE_AFTER - 1,
    "one failure left: re-registering does not reset the count",
  );
  assert.equal(back.reason, undefined);
  assert.equal(back.secret, "fresh");
  assert.equal(back.format, "slack");
  assert.equal(back.createdAt, NOW, "it keeps its place and creation time");

  // A hook that says it is gone is disabled at once, with its own reason.
  await store.put(entry(world, T0 + 30), null);
  const gone = (await store.claimDeliveries(NOW + 500_000, 50, 60)).find(
    (d) => d.webhook.id === hook(2, treasury).id,
  );
  assert.ok(gone);
  await store.finishDelivery(
    gone.id,
    { kind: "dead", result: "http 410", disable: "no longer exists" },
    NOW + 500_001,
  );
  assert.equal((await store.getWebhook(hook(2, treasury).id))?.reason, "no longer exists");

  // Removing a hook removes what was queued for it.
  await store.put(entry(world, T0 + 40), null);
  assert.equal(await store.removeWebhook(first.id), true);
  assert.equal(await store.removeWebhook(first.id), false);
  assert.equal(await store.getWebhook(first.id), undefined);
  const left = await store.claimDeliveries(NOW + 600_000, 50, 60);
  assert.ok(left.every((d) => d.webhook.id !== first.id));
}

// ---------------------------------------------------------------- pruning

async function pruningContract(store: PoolStore): Promise<void> {
  const world = makeWorld();
  const NOW = T0 + 10_000;
  const lonely = entry(world, T0 + 200, "expired");
  const treasury = lonely.proposal.treasury;
  await store.upsertWebhook(hook(1, treasury), NOW);
  const paidBase = entry(world, T0 + 210, "expired");
  const approved = {
    ...paidBase,
    proposal: {
      ...paidBase.proposal,
      approvals: [approvalRecord("s1", T0 + 211)],
      chunks: paidBase.proposal.chunks.map((c, i) =>
        i === 0 ? { ...c, state: "executed" as const } : c,
      ),
    },
  };
  const live = entry(world, T0 + 220);
  for (const e of [lonely, approved, live]) await store.put(e, null);
  const countFor = async (id: string): Promise<number> =>
    (await store.listEvents({ network: NET, treasury, limit: 100 })).filter(
      (e) => e.proposal === id,
    ).length;
  assert.equal(await countFor(lonely.proposal.id), 1);
  const queuedBefore = (await store.claimDeliveries(NOW + 1000, 50, 1)).length;
  assert.equal(queuedBefore, 3);

  assert.equal(await store.pruneEnded(T0 + 100), 0);
  assert.equal(await store.pruneEnded(Number.MAX_SAFE_INTEGER), 1);
  assert.equal(await store.get(lonely.proposal.id), undefined);
  assert.equal(await countFor(lonely.proposal.id), 0, "events go with their proposal");
  assert.equal(await countFor(approved.proposal.id), 1, "a proposal that paid keeps its events");
  assert.equal(await countFor(live.proposal.id), 1);
  const queuedAfter = (await store.claimDeliveries(NOW + 2000, 50, 1)).map((d) => d.event.proposal);
  assert.ok(!queuedAfter.includes(lonely.proposal.id), "its queued deliveries are gone too");
  assert.equal(queuedAfter.length, 2);
  // Finished deliveries are dropped once they are old.
  const [one] = queuedAfter.length > 0 ? await store.claimDeliveries(NOW + 3000, 1, 1) : [];
  if (one) await store.finishDelivery(one.id, { kind: "ok", result: "http 204" }, 50);
  await store.pruneEnded(100);
  assert.equal((await store.getWebhook(hook(1, treasury).id))?.lastResult, "http 204");
}

// ---------------------------------------------------------------- migration of an older database

const OLD_ROW = (world: World, at: number, withTx: boolean) => {
  const e = entry(world, at);
  const p = e.proposal;
  const chunk0 = p.chunks[0];
  if (!chunk0) throw new Error("no chunk");
  const proposal: Proposal = withTx
    ? {
        ...p,
        approvals: [approvalRecord("s1", at + 1)],
        chunks: [{ ...chunk0, state: "executed", txHash: "12".repeat(32) }],
        status: "executed",
      }
    : p;
  return { proposal, proof: e.proof };
};

const ROW_COLUMNS =
  "id, network, treasury, creator, status, open, created_at, updated_at, version, proposal, proof";

/** The proposals table as the first pool wrote it (no `txs`, no `approvals`). */
const OLD_V1 = `create table proposals (
  id text primary key, network text not null, treasury text not null, creator text not null,
  status text not null, open integer not null, created_at integer not null, updated_at integer not null,
  version integer not null, proposal text not null, proof text not null)`;

async function migrationContract(
  legacy: (schema: "first" | "hardened", rows: ReturnType<typeof OLD_ROW>[]) => Promise<void>,
  open: () => Promise<PoolStore>,
  schema: "first" | "hardened",
): Promise<void> {
  const world = makeWorld();
  const old = OLD_ROW(world, T0, true);
  const plain = OLD_ROW(world, T0 + 10, false);
  await legacy(schema, [old, plain]);
  const store = await open();
  try {
    // Nothing is lost: both rows read back, the older one is found by its transaction.
    const got = await store.get(old.proposal.id);
    assert.equal(got?.proposal.status, "executed");
    assert.equal(got?.version, 1);
    assert.equal((await store.stats()).proposals, 2);
    const listed = await store.list({ network: NET, treasury: old.proposal.treasury, limit: 10 });
    assert.equal(listed.items.length, 2);
    const byTx = await store.findByTx(NET, "12".repeat(32), 5);
    assert.deepEqual(
      byTx.map((s) => s.proposal.id),
      [old.proposal.id],
      "the transaction lookup is filled in for rows written before the column existed",
    );
    // The paid flag is filled in too, so pruning keeps a proposal that paid something.
    const paidChunks = old.proposal.chunks.map((c, i) =>
      i === 0 ? { ...c, state: "executed" as const } : c,
    );
    const expired = { ...old.proposal, status: "expired" as const, chunks: paidChunks };
    await store.put({ proposal: expired, proof: old.proof, updatedAt: T0 + 50 }, 1);
    assert.equal(await store.pruneEnded(Number.MAX_SAFE_INTEGER), 0, "the row that paid is kept");
    // New code writes to old rows: the log starts from the change, with the old row as the before.
    const row = await store.get(plain.proposal.id);
    assert.ok(row);
    const changed = { ...plain.proposal, approvals: [approvalRecord("s1", T0 + 30)] };
    await store.put({ proposal: changed, proof: plain.proof, updatedAt: T0 + 30 }, row.version, {
      need: 2,
    });
    const events = await store.listEvents({
      network: NET,
      treasury: plain.proposal.treasury,
      limit: 10,
    });
    assert.deepEqual(
      events.map((e) => [e.type, e.approvals]),
      [["approval.added", { have: 1, need: 2 }]],
    );
    // And a second open of the same database is a no-op.
  } finally {
    await store.close();
  }
  const again = await open();
  try {
    assert.equal((await again.stats()).proposals, 2);
    assert.equal((await again.findByTx(NET, "12".repeat(32), 5)).length, 1);
  } finally {
    await again.close();
  }
}

// ---------------------------------------------------------------- runner

let pg: TestPostgres;
before(async () => {
  pg = await startTestPostgres();
});
after(async () => {
  await pg?.stop();
});

const backends: { name: string; fresh: () => Promise<PoolStore> }[] = [
  { name: "sqlite", fresh: async () => new SqliteStore(":memory:") },
  {
    name: "postgres",
    fresh: async () => {
      await pg.reset();
      return new PostgresStore(pg.url, 1);
    },
  },
];

async function booksContract(store: PoolStore): Promise<void> {
  const treasury = "GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR";
  const reg = {
    network: "testnet" as const,
    treasury,
    kind: "classic" as const,
    fromLedger: 10,
    atCreation: true,
    creationTx: "ab".repeat(32),
    registrant: "r1",
    registeredAt: 1000,
  };
  const first = await store.registerBook(reg);
  assert.equal(first.created, true);
  assert.equal(first.state.throughLedger, 0);
  assert.equal(first.state.registration.atCreation, true);
  assert.equal(first.state.registration.creationTx, "ab".repeat(32));
  // Registering again changes nothing, whatever it says: only a revision (which the route authorizes) does.
  const again = await store.registerBook({ ...reg, fromLedger: 1, atCreation: false });
  assert.equal(again.created, false);
  assert.equal(again.state.registration.fromLedger, 10);
  assert.equal(again.state.registration.atCreation, true);
  assert.equal(await store.countBooksBy("r1"), 1);
  assert.equal(await store.countBooksBy("someone else"), 0);
  // A smart treasury registered late can be widened by an earlier start; its scan restarts.
  const late = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
  const lateReg = {
    ...reg,
    treasury: late,
    kind: "smart" as const,
    fromLedger: 500,
    atCreation: false,
    creationTx: undefined,
  };
  await store.registerBook(lateReg);
  await store.applySync("testnet", late, {
    movements: [],
    throughLedger: 600,
    gaps: [{ from: 500, to: 520, reason: "x" }],
    now: 1,
  });
  assert.equal(
    (await store.registerBook({ ...lateReg, fromLedger: 400, atCreation: true })).state.registration
      .fromLedger,
    500,
    "registering again never rewrites the start",
  );
  const wide = await store.reviseBook("testnet", late, {
    fromLedger: 400,
    atCreation: true,
    creationTx: "cd".repeat(32),
  });
  assert.equal(wide.registration.fromLedger, 400);
  assert.equal(wide.registration.atCreation, true);
  assert.equal(wide.throughLedger, 0);
  assert.equal(wide.gaps.length, 0);
  assert.equal(
    (await store.reviseBook("testnet", late, { fromLedger: 450, atCreation: false })).registration
      .fromLedger,
    400,
    "a later start never narrows the books",
  );
  // A read that began before the widening is measured against a start that no longer holds: its position is dropped.
  const stale = await store.applySync("testnet", late, {
    basedOn: { throughLedger: 600, fromLedger: 500 },
    movements: [],
    throughLedger: 700,
    now: 5,
  });
  assert.equal(stale.throughLedger, 0, "a stale read cannot leave a hole between the two starts");
  assert.equal(await store.countBooks(), 2);

  const mv = (n: number, asset = "native", delta = "5") => ({
    id: `${String(n).padStart(19, "0")}-0000000001`,
    source: "effects" as const,
    ledger: 100 + n,
    closedAt: 1_800_000_000 + n,
    txHash: String(n).padStart(64, "a"),
    asset,
    delta,
    kind: "transfer" as const,
    ...(n % 2 ? { counterparty: treasury } : {}),
  });
  const s1 = await store.applySync("testnet", treasury, {
    movements: [mv(1), mv(2), mv(3, "USD:G")],
    throughLedger: 200,
    cursors: { effects: "e1", transactions: "t1" },
    gaps: [{ from: 1, to: 5, reason: "test" }],
    authority: [{ id: "a1", type: "created", key: "GK", weight: 1 }],
    startsAtCreation: true,
    now: 2000,
  });
  assert.equal(s1.throughLedger, 200);
  assert.equal(s1.movements, 3);
  assert.deepEqual(s1.cursors, { effects: "e1", transactions: "t1" });
  assert.equal(s1.version, 2);

  // The same movements again change nothing; a failed read moves nothing but the error.
  const s2 = await store.applySync("testnet", treasury, {
    movements: [mv(1), mv(2), mv(4)],
    throughLedger: 150,
    cursors: { effects: "e2" },
    gaps: [{ from: 1, to: 5, reason: "test" }],
    authority: [{ id: "a1", type: "created", key: "GK", weight: 1 }],
    now: 3000,
  });
  assert.equal(s2.movements, 4, "three known, one new");
  assert.equal(s2.throughLedger, 200, "the position never moves back");
  assert.deepEqual(s2.cursors, { effects: "e2", transactions: "t1" });
  assert.equal(s2.gaps.length, 1);
  assert.equal(s2.authority.length, 1);
  assert.equal(s2.startsAtCreation, true);
  const failed = await store.applySync("testnet", treasury, {
    movements: [],
    throughLedger: 999,
    error: "the RPC refused",
    now: 4000,
  });
  assert.equal(failed.throughLedger, 200);
  assert.equal(failed.lastError, "the RPC refused");
  const ok = await store.applySync("testnet", treasury, {
    movements: [],
    throughLedger: 210,
    now: 5000,
  });
  assert.equal(ok.lastError, undefined);
  assert.equal(ok.throughLedger, 210);

  const all = await store.movementsOf("testnet", treasury, { limit: 100 });
  assert.deepEqual(
    all.map((m) => m.ledger),
    [101, 102, 103, 104],
    "in ledger order",
  );
  assert.equal(all[2]?.asset, "USD:G");
  assert.equal(all[0]?.counterparty, treasury);
  assert.equal(all[1]?.counterparty, undefined);
  const page = await store.movementsOf("testnet", treasury, {
    limit: 2,
    after: all[1]?.id as string,
  });
  assert.deepEqual(
    page.map((m) => m.ledger),
    [103, 104],
  );
  const onlyNative = await store.movementsOf("testnet", treasury, { asset: "native", limit: 100 });
  assert.equal(onlyNative.length, 3);
  assert.equal((await store.movementsOf("mainnet", treasury, { limit: 10 })).length, 0);
  await assert.rejects(
    store.applySync("testnet", "GBNOTREGISTERED", { movements: [], throughLedger: 1, now: 1 }),
    /not registered/,
  );
  const listed = await store.listBooks(10);
  assert.equal(listed.length, 2);
}

// ---------------------------------------------------------------- private reads

const readToken = (id: string, treasury: string, issuedAt: number, life = 1000): ReadTokenRow => ({
  id,
  network: "testnet",
  treasury,
  kind: "bearer",
  hash: id.repeat(4),
  issuer: "GISSUER",
  issuedAt,
  expiresAt: issuedAt + life,
});

async function privateReadsContract(store: PoolStore): Promise<void> {
  const A = "CA";
  const B = "CB";
  assert.equal(await store.isPrivate("testnet", A), false);
  assert.equal(await store.enablePrivate("testnet", A, "GISSUER", T0, 2), true);
  assert.equal(await store.enablePrivate("testnet", A, "GISSUER", T0 + 1, 2), false, "already on");
  assert.equal(await store.isPrivate("testnet", A), true);
  assert.equal(await store.isPrivate("mainnet", A), false);
  assert.equal(await store.enablePrivate("testnet", B, "GISSUER", T0, 2), true);
  await assert.rejects(
    () => store.enablePrivate("testnet", "CC", "GISSUER", T0, 2),
    (e: unknown) => e instanceof ReadCapReached && e.scope === "private",
  );
  assert.equal(await store.isPrivate("testnet", "CC"), false, "a refused one is not kept");

  // Six at once under a cap of three: exactly three are stored.
  const raced = await Promise.allSettled(
    ["a1", "a2", "a3", "a4", "a5", "a6"].map((id) => store.addReadToken(readToken(id, A, T0), 3)),
  );
  assert.equal(raced.filter((r) => r.status === "fulfilled").length, 3);
  const mine = await store.readTokensOf("testnet", A);
  assert.equal(mine.length, 3);
  assert.equal(mine[0]?.issuer, "GISSUER");
  const first = mine[0] as ReadTokenRow;
  assert.deepEqual(await store.getReadToken(first.id), first);
  assert.equal(await store.getReadToken("nothing"), undefined);

  // A revoked token and an expired one free their place and stop being active.
  assert.equal(await store.revokeReadToken(first.id, T0 + 5), true);
  assert.equal(await store.revokeReadToken(first.id, T0 + 6), false, "revoked once");
  assert.equal((await store.getReadToken(first.id))?.revokedAt, T0 + 5);
  await store.addReadToken(readToken("b1", B, T0, 10), 3);
  assert.deepEqual(
    (await store.activeReadTokens(T0 + 20, 10)).map((t) => t.id).sort(),
    mine
      .map((t) => t.id)
      .filter((id) => id !== first.id)
      .sort(),
  );
  await store.addReadToken(readToken("a7", A, T0 + 20), 3);

  // The sweep's page resumes after a cursor, ordered by treasury and id.
  const all = await store.activeReadTokens(T0 + 20, 10);
  assert.deepEqual(
    all.map((t) => `${t.treasury}:${t.id}`),
    [...all.map((t) => `${t.treasury}:${t.id}`)].sort(),
  );
  const head = await store.activeReadTokens(T0 + 20, 2);
  const tail = await store.activeReadTokens(T0 + 20, 10, {
    network: "testnet",
    treasury: head[1]?.treasury as string,
    id: head[1]?.id as string,
  });
  assert.deepEqual(
    [...head, ...tail].map((t) => t.id),
    all.map((t) => t.id),
  );

  // Long expired tokens are deleted.
  assert.equal(await store.purgeReadTokens(T0 + 11), 1, "b1 expired at T0 + 10");
  assert.equal((await store.readTokensOf("testnet", B)).length, 0);

  // Turning off revokes every token of that treasury and no other.
  await store.addReadToken(readToken("b2", B, T0 + 20), 3);
  assert.equal(await store.disablePrivate("testnet", A, T0 + 30, "GISSUER"), true);
  assert.equal(await store.disablePrivate("testnet", A, T0 + 31, "GISSUER"), false);
  assert.equal(await store.isPrivate("testnet", A), false);
  assert.ok((await store.readTokensOf("testnet", A)).every((t) => t.revokedAt !== undefined));
  assert.equal((await store.getReadToken("b2"))?.revokedAt, undefined);
}

/** Notices that belong to no proposal are kept while a treasury has a hook or private reads on, and cleared with the sweep when it has neither. */
async function idleNoticesContract(store: PoolStore): Promise<void> {
  const NET2 = "testnet" as const;
  const idle = "CIDLE";
  const kept = "CKEPT";
  for (const t of [idle, kept]) {
    assert.equal(await store.enablePrivate(NET2, t, "GISSUER", T0, 5), true);
    assert.equal(await store.disablePrivate(NET2, t, T0 + 1, "GISSUER"), true);
  }
  // `kept` turns private reads on again: it is a treasury the pool still has a reason to remember.
  assert.equal(await store.enablePrivate(NET2, kept, "GISSUER", T0 + 2, 5), true);
  const count = async (t: string): Promise<number> =>
    (await store.listEvents({ network: NET2, treasury: t, limit: 100 })).length;
  assert.equal(await count(idle), 2);
  assert.equal(await count(kept), 3);
  await store.pruneEnded(T0 + 1000);
  assert.equal(await count(idle), 0, "an idle treasury's notices are cleared");
  assert.equal(await count(kept), 3, "a treasury with private reads on keeps them");
  assert.equal((await store.eventMark(NET2, idle)).count, 0);
}

const cases: [string, (store: PoolStore) => Promise<void>][] = [
  ["notices of an idle treasury are cleared by the sweep", idleNoticesContract],
  ["private reads: switch, tokens, caps, revocation and the sweep's page", privateReadsContract],
  ["books: registration, resumable idempotent sync, gaps and ordered movements", booksContract],
  ["proposals, listing, paging, pruning and transaction lookup", proposalsContract],
  ["events are written with the proposal, in order, once", eventsContract],
  ["webhooks and the delivery queue", webhooksContract],
  ["pruning takes events and queued deliveries with the proposal", pruningContract],
];

for (const b of backends) {
  for (const [name, run] of cases) {
    test(`${b.name} store: ${name}`, async () => {
      const store = await b.fresh();
      try {
        await run(store);
      } finally {
        await store.close();
      }
    });
  }
}

for (const schema of ["first", "hardened"] as const) {
  test(`sqlite store: a database from the ${schema} schema is migrated in place without loss`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "pool-migrate-"));
    const path = join(dir, "pool.sqlite");
    try {
      await migrationContract(
        async (sch, rows) => {
          const db = new DatabaseSync(path);
          db.exec(OLD_V1);
          if (sch === "hardened") {
            db.exec("alter table proposals add column txs text not null default ''");
            db.exec("alter table proposals add column approvals integer not null default 0");
          }
          for (const r of rows) insertOld(db, r, sch);
          db.close();
        },
        async () => new SqliteStore(path),
        schema,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test(`postgres store: a database from the ${schema} schema is migrated in place without loss`, async () => {
    await pg.reset();
    await migrationContract(
      async (sch, rows) => {
        // The test engine serves one connection at a time: the legacy writer closes before the store opens.
        const sql = postgres(pg.url, { max: 1, onnotice: () => {} });
        try {
          await sql.unsafe(OLD_V1.replace(/integer not null/g, "bigint not null"));
          if (sch === "hardened") {
            await sql.unsafe("alter table proposals add column txs text not null default ''");
            await sql.unsafe(
              "alter table proposals add column approvals integer not null default 0",
            );
          }
          for (const r of rows) {
            const p = r.proposal;
            const cols = sch === "hardened" ? `${ROW_COLUMNS}, txs, approvals` : ROW_COLUMNS;
            const values: (string | number)[] = [
              p.id,
              p.network,
              p.treasury,
              p.creator,
              p.status,
              0,
              p.createdAt,
              p.createdAt,
              1,
              canonicalJson(p),
              canonicalJson(r.proof),
            ];
            if (sch === "hardened") values.push(txOf(p), p.approvals.length);
            await sql.unsafe(
              `insert into proposals (${cols}) values (${values.map((_, i) => `$${i + 1}`).join(", ")})`,
              values,
            );
          }
        } finally {
          await sql.end({ timeout: 5 });
        }
      },
      async () => new PostgresStore(pg.url, 1),
      schema,
    );
  });
}

function txOf(p: Proposal): string {
  const hashes = p.chunks.map((c) => c.txHash).filter((h): h is string => typeof h === "string");
  return ` ${hashes.join(" ")} `;
}

function insertOld(
  db: DatabaseSync,
  r: ReturnType<typeof OLD_ROW>,
  schema: "first" | "hardened",
): void {
  const p = r.proposal;
  const cols = schema === "hardened" ? `${ROW_COLUMNS}, txs, approvals` : ROW_COLUMNS;
  const values: (string | number)[] = [
    p.id,
    p.network,
    p.treasury,
    p.creator,
    p.status,
    0,
    p.createdAt,
    p.createdAt,
    1,
    canonicalJson(p),
    canonicalJson(r.proof),
  ];
  if (schema === "hardened") values.push(txOf(p), p.approvals.length);
  db.prepare(`insert into proposals (${cols}) values (${values.map(() => "?").join(", ")})`).run(
    ...values,
  );
}

test("sqlite store keeps proposals across a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-store-"));
  try {
    const path = join(dir, "nested", "pool.sqlite");
    const world = makeWorld();
    const e = entry(world, T0);
    const first = new SqliteStore(path);
    await first.put(e, null);
    await first.put({ ...e, updatedAt: T0 + 5 }, 1);
    await first.close();
    const second = new SqliteStore(path);
    const got = await second.get(e.proposal.id);
    assert.equal(got?.version, 2);
    assert.equal(got?.updatedAt, T0 + 5);
    await second.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a first connection that fails is not kept: the next call tries again and works", async () => {
  await pg.reset();
  const target = new URL(pg.url);
  // A port nothing listens on yet: the first call fails to connect.
  const probe = net.createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise((r) => probe.close(r));
  const store = new PostgresStore(`postgres://postgres:postgres@127.0.0.1:${port}/postgres`, 1);
  await assert.rejects(() => store.stats());
  // The database comes up on that port (a forwarder to the test engine), as in a rolling deploy.
  const forward = net.createServer((client) => {
    const up = net.connect(Number(target.port), target.hostname);
    client.pipe(up).pipe(client);
    const end = () => {
      client.destroy();
      up.destroy();
    };
    client.on("error", end);
    up.on("error", end);
    client.on("close", end);
  });
  await new Promise<void>((r) => forward.listen(port, "127.0.0.1", r));
  try {
    assert.deepEqual(await store.stats(), { proposals: 0, open: 0 });
  } finally {
    await store.close();
    await new Promise((r) => forward.close(r));
  }
});
