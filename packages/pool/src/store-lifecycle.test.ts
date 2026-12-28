import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { foldToFit, movementToJson, openProposal } from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import postgres from "postgres";
import { PostgresStore } from "./postgres.js";
import { SecretBox } from "./secret-box.js";
import { SqliteStore } from "./sqlite.js";
import { BookCapReached, type PoolStore } from "./store.js";
import { makeWorld, T0 } from "./test-support/fixtures.js";
import { startTestPostgres, type TestPostgres } from "./test-support/pgserver.js";

const NET = "testnet" as const;
const A = "GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR";
const B = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const C = "GDQP2KPQGKIHYJGXNUIYOMHARUARCA7DJT5FO2FFOOKY3B2WSQHG4W37";

const reg = (treasury: string, registrant: string, at = 1000) => ({
  network: NET,
  treasury,
  kind: "classic" as const,
  fromLedger: 10,
  atCreation: false,
  registeredAt: at,
  registrant,
});

const movement = (n: number) => ({
  id: `${String(n).padStart(19, "0")}-0000000001`,
  source: "effects" as const,
  ledger: 100 + n,
  closedAt: T0 + n,
  txHash: String(n).padStart(64, "a"),
  asset: "native",
  delta: "5",
  kind: "transfer" as const,
});

async function bookCaps(store: PoolStore): Promise<void> {
  const caps = { pool: 2, perRegistrant: 1 };
  assert.equal((await store.registerBook(reg(A, "r1"), caps)).created, true);
  // Registering the same treasury again is not a new book, so it is not counted against anything.
  assert.equal((await store.registerBook(reg(A, "r1"), caps)).created, false);
  await assert.rejects(
    store.registerBook(reg(B, "r1"), caps),
    (e: unknown) => e instanceof BookCapReached && e.scope === "registrant" && e.limit === 1,
  );
  assert.equal((await store.registerBook(reg(B, "r2"), caps)).created, true);
  await assert.rejects(
    store.registerBook(reg(C, "r3"), caps),
    (e: unknown) => e instanceof BookCapReached && e.scope === "pool" && e.limit === 2,
  );
  assert.equal(await store.countBooks(), 2);
  // Many at once: the caps hold however the registrations interleave.
  const racers = await Promise.allSettled(
    ["r4", "r5", "r6"].map((r, i) =>
      store.registerBook(reg(`G${i}`.padEnd(56, "A"), r), { pool: 3, perRegistrant: 9 }),
    ),
  );
  assert.equal(racers.filter((r) => r.status === "fulfilled").length, 1, "only one place was left");
  assert.equal(await store.countBooks(), 3);
}

async function bookReserve(store: PoolStore): Promise<void> {
  const caps = { pool: 3, perRegistrant: 9, open: 1 };
  assert.equal((await store.registerBook(reg(A, "r1"), caps)).created, true);
  await assert.rejects(
    store.registerBook(reg(B, "r2"), caps),
    (e: unknown) => e instanceof BookCapReached && e.scope === "open" && e.limit === 1,
  );
  // A treasury whose creation was shown takes one of the places kept for it.
  const proven = { ...reg(B, "r2"), atCreation: true, creationTx: "ab".repeat(32) };
  assert.equal((await store.registerBook(proven, caps)).created, true);
  assert.equal((await store.registerBook({ ...proven, treasury: C }, caps)).created, true);
  await assert.rejects(
    store.registerBook({ ...proven, treasury: "G".padEnd(56, "D") }, caps),
    (e: unknown) => e instanceof BookCapReached && e.scope === "pool",
  );
}

async function bookIdle(store: PoolStore): Promise<void> {
  await store.registerBook(reg(A, "r1", 1000));
  await store.registerBook(reg(B, "r1", 1000));
  await store.registerBook(reg(C, "r1", 1000));
  await store.applySync(NET, A, { movements: [movement(1)], throughLedger: 200, now: 1000 });
  // A read inside the gap writes nothing; one after it moves the book's last use forward.
  await store.touchBook(NET, B, 1500, 3600);
  await store.touchBook(NET, C, 5000, 3600);
  // Syncing in new movements counts as use, without anyone reading.
  await store.applySync(NET, A, { movements: [movement(2)], throughLedger: 300, now: 9000 });
  assert.equal(await store.releaseIdleBooks(1000), 0, "nothing is older than its registration");
  assert.equal(await store.releaseIdleBooks(4000), 1, "the book nobody touched is released");
  assert.equal(await store.getBook(NET, B), undefined);
  assert.ok(await store.getBook(NET, C));
  assert.ok(await store.getBook(NET, A), "new movements keep a book");
  assert.equal(
    await store.releaseIdleBooks(6000),
    1,
    "the book last touched at 5000 is released next",
  );
  assert.equal(await store.releaseIdleBooks(10_000), 1);
  assert.equal(await store.countBooks(), 0);
  assert.deepEqual(
    await store.movementsOf(NET, A, { limit: 10 }),
    [],
    "the movements go with the book",
  );
  // A book registered again after its release starts afresh.
  assert.equal((await store.registerBook(reg(A, "r1", 20_000))).created, true);
}

async function smartBooksKept(store: PoolStore): Promise<void> {
  const smart = (letter: string, atCreation = false) => ({
    ...reg(`C${letter}`.padEnd(56, "A"), "r1"),
    kind: "smart" as const,
    atCreation,
    ...(atCreation ? { creationTx: "ab".repeat(32) } : {}),
  });
  const moved = smart("M");
  const created = smart("P", true);
  const empty = smart("E");
  for (const book of [moved, created, empty, reg(B, "r1")]) await store.registerBook(book);
  await store.applySync(NET, moved.treasury, {
    movements: [{ ...movement(1), source: "events" }],
    throughLedger: 200,
    now: 1000,
  });
  await store.applySync(NET, B, { movements: [movement(2)], throughLedger: 200, now: 1000 });

  assert.equal(await store.releaseIdleBooks(5000), 2, "the classic book and the empty smart one");
  assert.equal(await store.getBook(NET, B), undefined);
  assert.equal(await store.getBook(NET, empty.treasury), undefined);
  assert.ok(await store.getBook(NET, created.treasury), "a verified creation cannot be read again");
  assert.equal(
    (await store.movementsOf(NET, moved.treasury, { limit: 10 })).length,
    1,
    "the chain no longer gives these movements back",
  );
  assert.equal(await store.countBooks(), 2, "kept books count toward the pool's ceiling");

  // Idle kept books hold no place of their registrant's, so the address can register again.
  assert.equal(await store.countBooksBy("r1"), 2);
  assert.equal(await store.countBooksBy("r1", 5000), 0);
  const next = await store.registerBook(reg(C, "r1", 6000), {
    pool: 10,
    perRegistrant: 1,
    activeSince: 5000,
  });
  assert.equal(next.created, true);
}

async function idleSlots(store: PoolStore): Promise<void> {
  const NOW = 10_000;
  const [quiet, held, busy, tokened] = ["Q", "H", "B", "T"].map((l) => `C${l}`.padEnd(56, "A"));
  assert.ok(quiet && held && busy && tokened);
  const signer = "GSIGNERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  for (const t of [quiet, held, busy, tokened]) await store.enablePrivate(NET, t, signer, 1000, 50);
  await store.registerBook({ ...reg(held, "r1"), kind: "smart" as const });
  await store.upsertWebhook(hook(7, busy), 1000);
  await store.addReadToken(
    {
      id: "t1".padStart(16, "0"),
      network: NET,
      treasury: tokened,
      kind: "view" as never,
      hash: "ab".repeat(32),
      issuer: signer,
      issuedAt: 1000,
      expiresAt: NOW + 5000,
    },
    50,
  );
  // A hook that was switched off long ago, and one that is on, and a switched off one that is recent.
  const world = makeWorld();
  const key = world.keys[0];
  assert.ok(key);
  const p = openProposal(world.smartDraft(T0).proposal, T0);
  const dead = await store.upsertWebhook(hook(8, p.treasury), 1000);
  const alive = await store.upsertWebhook(hook(9, B), 1000);
  await store.put({ proposal: p, proof: world.proof(p, key), updatedAt: T0 }, null);
  const [claimed] = await store.claimDeliveries(T0 + 1000, 5, 60);
  assert.ok(claimed);
  await store.finishDelivery(
    claimed.id,
    { kind: "dead", result: "http 410", disable: "gone" },
    2000,
  );
  assert.equal(await store.isPrivate(NET, quiet), true);

  const none = await store.releaseIdle(500, NOW);
  assert.deepEqual(none, { hooks: 0, privateReads: 0 }, "nothing is older than the line");
  const out = await store.releaseIdle(5000, NOW);
  assert.equal(out.privateReads, 1, "only the treasury that holds nothing and has no live token");
  assert.equal(await store.isPrivate(NET, quiet), false);
  assert.equal(await store.isPrivate(NET, held), true, "a book keeps it");
  assert.equal(await store.isPrivate(NET, busy), true, "a hook keeps it");
  assert.equal(await store.isPrivate(NET, tokened), true, "a token that still works keeps it");
  assert.equal(out.hooks, 1, "the hook that stayed off");
  assert.equal(await store.getWebhook(dead.id), undefined);
  assert.ok(await store.getWebhook(alive.id), "an active hook stays");
}

async function sizes(store: PoolStore): Promise<void> {
  assert.equal((await store.footprint()).largestProposalBytes, 0);
  const world = makeWorld();
  const key = world.keys[0];
  assert.ok(key);
  const p = openProposal(world.smartDraft(T0).proposal, T0);
  await store.put({ proposal: p, proof: world.proof(p, key), updatedAt: T0 }, null);
  const fp = await store.footprint();
  assert.ok(fp.largestProposalBytes > 100);
  assert.equal(await store.countStored(NET, p.treasury), 1);
  assert.equal(await store.countStored(NET, A), 0);
}

const hook = (n: number, treasury: string) => ({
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
});

async function webhookChanges(store: PoolStore): Promise<void> {
  const NOW = T0 + 100;
  const one = await store.upsertWebhook(
    hook(1, A),
    NOW,
    undefined,
    "GSIGNERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  );
  assert.equal(one.rotatedAt, undefined, "a first registration is not a rotation");
  const two = await store.upsertWebhook(
    hook(2, A),
    NOW + 1,
    undefined,
    "GSIGNERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  );
  const events = await store.listEvents({ network: NET, treasury: A, limit: 10 });
  const changes = events.filter((e) => e.type === "webhook.changed").reverse();
  assert.equal(changes.length, 2);
  assert.deepEqual(changes[1]?.webhook, {
    action: "registered",
    by: changes[1]?.webhook?.by,
    active: 2,
    total: 2,
  });
  assert.equal(changes[1]?.proposal, "");
  assert.ok(!JSON.stringify(changes).includes("hooks.example.com"), "a change names no URL");
  // The first hook hears of the second; the second does not hear of itself.
  const claimed = await store.claimDeliveries(NOW + 1000, 50, 60);
  assert.deepEqual(
    claimed.map((d) => [d.webhook.id, d.event.type, d.event.webhook?.total]),
    [[one.id, "webhook.changed", 2]],
  );
  // Registering a hook again is a rotation, and the log says so.
  const again = await store.upsertWebhook(
    hook(2, A),
    NOW + 50,
    undefined,
    "GSIGNERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  );
  assert.equal(again.rotatedAt, NOW + 50);
  assert.equal(
    await store.removeWebhook(two.id, {
      by: "GSIGNERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      at: NOW + 60,
    }),
    true,
  );
  const last = (await store.listEvents({ network: NET, treasury: A, limit: 1 }))[0];
  assert.equal(last?.type, "webhook.changed");
  assert.equal(last?.webhook?.action, "removed");
  assert.equal(last?.webhook?.active, 1);
  // A removal that does not name who did it writes nothing (the sweep's own cleanups).
  const before = (await store.listEvents({ network: NET, treasury: A, limit: 50 })).length;
  assert.equal(await store.removeWebhook(one.id), true);
  assert.equal((await store.listEvents({ network: NET, treasury: A, limit: 50 })).length, before);
}

async function accessChanges(store: PoolStore): Promise<void> {
  const by = "GSIGNERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const hookOne = await store.upsertWebhook(hook(1, A), T0, undefined, by);
  const log = async () =>
    (await store.listEvents({ network: NET, treasury: A, limit: 50 }))
      .filter((e) => e.type === "access.changed")
      .reverse();
  const token = (id: string, kind: "bearer" | "feed") => ({
    id,
    network: NET,
    treasury: A,
    kind,
    hash: id.repeat(4),
    issuer: by,
    issuedAt: T0 + 20,
    expiresAt: T0 + 2000,
  });

  assert.equal(await store.enablePrivate(NET, A, by, T0 + 10, 5), true);
  assert.equal(await store.enablePrivate(NET, A, by, T0 + 11, 5), false);
  await store.addReadToken(token("aaaaaaaaaaaaaaaa", "bearer"), 5);
  await store.addReadToken(token("bbbbbbbbbbbbbbbb", "feed"), 5);
  assert.equal(await store.revokeReadToken("nothing", T0 + 30, by), false);
  assert.equal(await store.revokeReadToken("aaaaaaaaaaaaaaaa", T0 + 31, by), true);
  assert.equal(await store.revokeReadToken("aaaaaaaaaaaaaaaa", T0 + 32, by), false);
  assert.equal(await store.revokeReadToken("bbbbbbbbbbbbbbbb", T0 + 33), true, "the sweep's own");
  assert.equal(await store.disablePrivate(NET, A, T0 + 40, by), true);
  assert.equal(await store.disablePrivate(NET, A, T0 + 41, by), false);

  // One event per change that took effect, none for a repeat, an unknown token or the sweep.
  const events = await log();
  const short = events[0]?.access?.by;
  assert.ok(short && !short.includes(by), "the signer is named by its short id");
  assert.deepEqual(
    events.map((e) => e.access),
    [
      { action: "on", by: short, active: 0 },
      { action: "issue", by: short, active: 1, token: { id: "aaaaaaaaaaaaaaaa", kind: "bearer" } },
      { action: "issue", by: short, active: 2, token: { id: "bbbbbbbbbbbbbbbb", kind: "feed" } },
      { action: "revoke", by: short, active: 1, token: { id: "aaaaaaaaaaaaaaaa", kind: "bearer" } },
      { action: "off", by: short, active: 0 },
    ],
  );
  assert.ok(events.every((e) => e.proposal === "" && e.short === ""));
  assert.ok(!JSON.stringify(events).includes("a".repeat(17)), "no token hash in an event");
  // The treasury's own hook is told of each one, and `off` is the last entry of the log.
  const told = await store.claimDeliveries(T0 + 10_000, 50, 60);
  assert.deepEqual(
    told.filter((d) => d.event.type === "access.changed").map((d) => d.webhook.id),
    events.map(() => hookOne.id),
  );
  const last = (await store.listEvents({ network: NET, treasury: A, limit: 1 }))[0];
  assert.equal(last?.access?.action, "off");
}

const dustRow = (n: number) => ({
  id: `${String(n).padStart(19, "0")}-0000000001`,
  source: "events" as const,
  ledger: n,
  closedAt: 1_800_000_000,
  txHash: "a".repeat(64),
  asset: "native",
  delta: 5n,
  kind: "transfer" as const,
  counterparty: A,
});

async function foldedRows(store: PoolStore): Promise<void> {
  await store.registerBook({ ...reg(C, "r1"), kind: "smart", fromLedger: 150 });
  const apply = (
    rows: ReturnType<typeof dustRow>[],
    basedOn?: { throughLedger: number; fromLedger: number },
  ) =>
    store.applySync(NET, C, {
      movements: foldToFit(rows, { room: 100, noiseRoom: 100 }).movements.map(movementToJson),
      throughLedger: 300,
      ...(basedOn ? { basedOn } : {}),
      now: 1000,
    });
  const sum = async () =>
    (await store.movementsOf(NET, C, { limit: 100 })).reduce((n, r) => n + BigInt(r.delta), 0n);
  await apply([dustRow(201), dustRow(202)]);
  await apply([dustRow(201), dustRow(202)]);
  assert.equal(await sum(), 10n, "the same transfers read twice are stored once");
  await store.reviseBook(NET, C, { fromLedger: 100, atCreation: false });
  assert.equal(
    (await store.movementsOf(NET, C, { limit: 100 })).length,
    0,
    "folded rows go with a widening",
  );
  assert.equal((await store.getBook(NET, C))?.movements, 0);
  // A read that began before the widening is out of date and stores nothing.
  await apply([dustRow(201), dustRow(202)], { throughLedger: 0, fromLedger: 150 });
  assert.equal(await sum(), 0n);
  await apply([dustRow(120), dustRow(201), dustRow(202)], { throughLedger: 0, fromLedger: 100 });
  assert.equal(await sum(), 15n, "the wider read counts each transfer once");
  assert.equal((await store.getBook(NET, C))?.movements, 1);
}

async function bulkRows(store: PoolStore): Promise<void> {
  await store.registerBook({ ...reg(C, "r1"), kind: "smart", fromLedger: 100 });
  const flood = Array.from({ length: 30 }, (_, i) => ({
    ...dustRow(200 + i),
    delta: 11_000n,
    counterparty: Keypair.random().publicKey(),
  }));
  await store.applySync(NET, C, {
    movements: foldToFit(flood, { room: 10, noiseRoom: 5 }).movements.map(movementToJson),
    throughLedger: 300,
    now: 1000,
  });
  const rows = await store.movementsOf(NET, C, { limit: 100 });
  assert.ok(rows.length > 0 && rows.length <= 10);
  assert.ok(
    rows.every((r) => r.bulk === true),
    "the flag is stored, not recomputed",
  );
}

const cases: [string, (store: PoolStore) => Promise<void>][] = [
  ["folded dust is counted once across repeated and widened reads", foldedRows],
  ["a folded row that took in larger transfers keeps its mark", bulkRows],
  ["book caps hold exactly, even when registrations arrive together", bookCaps],
  ["places are kept for treasuries that proved their creation", bookReserve],
  ["an idle book is released with its movements; reading or new movements keeps it", bookIdle],
  ["a smart book the chain could not rebuild is kept when idle", smartBooksKept],
  ["a private-reads slot that holds nothing and a hook that stayed off are given back", idleSlots],
  ["the footprint and the per-treasury count follow what is stored", sizes],
  [
    "a webhook change is an event for the other hooks, never with a URL, and a re-registration is a rotation",
    webhookChanges,
  ],
  [
    "turning private reads on or off and issuing or revoking a token are events, never with a token value",
    accessChanges,
  ],
];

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

// ---------------------------------------------------------------- sealed webhook values

const KEY = "ab".repeat(32);
const OTHER = "cd".repeat(32);

test("sqlite: webhook URLs and secrets are sealed at rest, read back whole, and plain rows from before the key are sealed at start", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-sealed-"));
  const path = join(dir, "pool.sqlite");
  const raw = (): { url: string; secret: string } => {
    const db = new DatabaseSync(path);
    try {
      return db.prepare("select url, secret from webhooks").get() as {
        url: string;
        secret: string;
      };
    } finally {
      db.close();
    }
  };
  try {
    const plain = new SqliteStore(path);
    await plain.upsertWebhook(hook(1, A), T0);
    await plain.close();
    assert.equal(raw().url, "https://hooks.example.com/1", "stored plain while no key is set");

    const sealed = new SqliteStore(path, { secretBox: new SecretBox(KEY) });
    assert.equal((await sealed.getWebhook(hook(1, A).id))?.url, "https://hooks.example.com/1");
    assert.match(raw().url, /^enc1:/, "the plain row was sealed when the pool started with a key");
    assert.match(raw().secret, /^enc1:/);
    assert.ok(!raw().url.includes("hooks.example.com"));
    assert.equal((await sealed.getWebhook(hook(1, A).id))?.secret, "secret1");
    await sealed.upsertWebhook(hook(2, A), T0 + 1);
    assert.equal((await sealed.webhooksOf(NET, A)).length, 2);
    await sealed.close();

    const wrong = new SqliteStore(path, { secretBox: new SecretBox(OTHER) });
    // A row the key cannot open is shown as disabled with the reason; it never fails the read.
    const unopened = await wrong.getWebhook(hook(1, A).id);
    assert.equal(unopened?.status, "disabled");
    assert.match(unopened?.reason ?? "", /POOL_SECRET_KEY/);
    assert.equal(unopened?.secret, null);
    await wrong.close();

    const nokey = new SqliteStore(path);
    const unopenedNoKey = await nokey.getWebhook(hook(1, A).id);
    assert.equal(unopenedNoKey?.status, "disabled");
    assert.match(unopenedNoKey?.reason ?? "", /POOL_SECRET_KEY/);
    await nokey.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("postgres: webhook values are sealed at rest the same way", async () => {
  await pg.reset();
  const plain = new PostgresStore(pg.url, 1);
  await plain.upsertWebhook(hook(1, A), T0);
  await plain.close();
  const sealed = new PostgresStore(pg.url, 1, { secretBox: new SecretBox(KEY) });
  assert.equal((await sealed.getWebhook(hook(1, A).id))?.url, "https://hooks.example.com/1");
  await sealed.close();
  const sql = postgres(pg.url, { max: 1, onnotice: () => {} });
  try {
    const rows = await sql<{ url: string; secret: string }[]>`select url, secret from webhooks`;
    assert.match(rows[0]?.url ?? "", /^enc1:/);
    assert.match(rows[0]?.secret ?? "", /^enc1:/);
  } finally {
    await sql.end({ timeout: 5 });
  }
});

test("the key must be 64 hexadecimal characters", () => {
  assert.throws(() => new SecretBox("short"), /64 hexadecimal/);
  const box = new SecretBox(KEY);
  const sealedText = box.seal("hello");
  assert.notEqual(sealedText, box.seal("hello"), "a fresh nonce every time");
  assert.equal(box.open(sealedText), "hello");
  assert.equal(box.open("plain value"), "plain value");
});

test("a database folder the pool creates is private to its user", () => {
  const root = mkdtempSync(join(tmpdir(), "mc-dir-"));
  try {
    const path = join(root, "data", "pool.sqlite");
    const store = new SqliteStore(path);
    const mode = statSync(join(root, "data")).mode & 0o777;
    assert.equal(mode & 0o077, 0, `folder mode ${mode.toString(8)}`);
    void store.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
