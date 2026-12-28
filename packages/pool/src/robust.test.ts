import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  bookMessage,
  draftOf,
  newProposal,
  openProposal,
  readAccessMessage,
  readTokenTarget,
  signMessage,
} from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import { createPool } from "./handlers.js";
import { listen } from "./http.js";
import { RateLimiter } from "./limits.js";
import { PostgresStore } from "./postgres.js";
import { SecretBox } from "./secret-box.js";
import { originsOf } from "./settings.js";
import { SqliteStore } from "./sqlite.js";
import type { PoolStore } from "./store.js";
import { NOTICES_KEPT, UNSEALABLE } from "./store-rows.js";
import { booksPool, idOf } from "./test-support/books-pool.js";
import { makeWorld, T0 } from "./test-support/fixtures.js";
import { startTestPostgres, type TestPostgres } from "./test-support/pgserver.js";
import { call, setup, signed } from "./test-support/testkit.js";

test("a full limiter forgets the windows that began longest ago and does not sweep the map", () => {
  let t = 0;
  const l = new RateLimiter(2, 3600, () => t, 3);
  let swept = 0;
  const sweep = l.sweep.bind(l);
  l.sweep = () => {
    swept += 1;
    sweep();
  };
  for (const key of ["a", "b", "c"]) {
    t += 1;
    assert.ok(l.hit(key).ok);
  }
  t += 1;
  assert.ok(l.hit("d").ok, "a new key fits by forgetting the oldest, a");
  assert.ok(l.hit("c").ok);
  assert.equal(l.hit("c").ok, false, "c is still counted");
  assert.ok(l.hit("d").ok);
  assert.equal(l.hit("d").ok, false, "d is still counted");
  assert.ok(l.hit("a").ok, "a was forgotten and starts again");
  assert.equal(swept, 0, "no pass over the whole map was made");
});

test("a full limiter never lifts a block that is still running to make room for a new key", () => {
  let t = 0;
  const l = new RateLimiter(1, 3600, () => t, 3);
  for (const key of ["a", "b", "c"]) {
    t += 1;
    assert.ok(l.hit(key).ok);
    assert.equal(l.hit(key).ok, false, `${key} is stopped`);
  }
  // Every place holds a stopped key. A flood of new keys does not lift any of them.
  for (let i = 0; i < 50; i++) {
    t += 1;
    l.hit(`flood${i}`);
  }
  for (const key of ["a", "b", "c"]) assert.ok(l.blocked(key), `${key} is still stopped`);
  // Once their window ends the places are free again.
  t += 3600;
  assert.equal(l.blocked("a"), false);
  assert.ok(l.hit("late").ok);
});

test("signed changes from everyone together have one budget of chain reads, spent before the read", async () => {
  const { world, pool, clock } = setup({ writeChainReadsPerMinute: 4 });
  const [a] = world.keys as [Keypair];
  const { proposal, draft } = world.smartDraft();
  assert.equal(
    (await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) })).status,
    201,
  );
  const id = { id: proposal.id, network: "testnet" as const, treasury: proposal.treasury };
  let reads = 0;
  const real = world.chain.state.bind(world.chain);
  world.chain.state = async (...args) => {
    reads += 1;
    return real(...args);
  };
  const cancel = `/v1/proposals/${proposal.id}/cancel`;
  for (let i = 0; i < 3; i++) {
    const r = await call(pool, "POST", cancel, signed("cancel", id, Keypair.random()));
    assert.equal(r.json.error.code, "not_a_signer");
  }
  const stopped = await call(pool, "POST", cancel, signed("cancel", id, Keypair.random()));
  assert.equal(stopped.status, 429, JSON.stringify(stopped.json));
  assert.equal(reads, 3, "the fourth stranger cost the node no read");
  clock.t += 61;
  const again = await call(pool, "POST", cancel, signed("cancel", id, Keypair.random(), clock.t));
  assert.equal(again.json.error.code, "not_a_signer", "the budget is back after the minute");
});

test("a book with more movements than the limit is not built into a statement and the answer names the command that does", async () => {
  const { pool, clock } = booksPool({ statementMovements: 2 });
  const id = idOf("B");
  await call(pool, "POST", "/v1/treasuries", { treasury: id });
  clock.t += 100;
  await pool.index();
  const st = await call(pool, "GET", `/v1/treasuries/${id}/statement`);
  assert.equal(st.status, 413, JSON.stringify(st.json));
  assert.equal(st.json.error.code, "too_large");
  assert.match(st.json.error.message, /carried books .* --direct/);
  const status = await call(pool, "GET", `/v1/treasuries/${id}/books`);
  assert.equal(status.status, 200, "the book itself is still served");
});

test("no more statements are built at once than the pool allows: a new build past it is put off with the minute to wait", async () => {
  const { pool, clock } = booksPool({ statementBuildsAtOnce: 0 });
  const id = idOf("B");
  await call(pool, "POST", "/v1/treasuries", { treasury: id });
  clock.t += 100;
  await pool.index();
  const st = await call(pool, "GET", `/v1/treasuries/${id}/statement`);
  assert.equal(st.status, 429, JSON.stringify(st.json));
  assert.match(st.json.error.message, /Too many statements are being built/);
  assert.equal(st.headers.get("retry-after"), "60");
});

/** One request on a plain socket, so the target is sent exactly as written. */
function raw(port: number, text: string): Promise<string> {
  return new Promise((resolve) => {
    const s = connect(port, "127.0.0.1", () => s.write(text));
    let out = "";
    s.on("data", (d) => {
      out += d.toString();
    });
    s.on("close", () => resolve(out));
    s.on("error", () => resolve(out));
    setTimeout(() => s.destroy(), 3000).unref();
  });
}

test("a request target that starts with two slashes is a path, not another host's address", async () => {
  const world = makeWorld();
  const store = new SqliteStore(":memory:");
  const pool = createPool({ store, chain: world.chain });
  const { server, url } = await listen(pool, { port: 0 });
  const port = Number(new URL(url).port);
  try {
    const plain = await raw(
      port,
      "GET /v1/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    );
    assert.match(plain, /^HTTP\/1\.1 200/);
    const doubled = await raw(
      port,
      "GET //anything.example/v1/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    );
    assert.match(doubled, /^HTTP\/1\.1 404/, doubled.slice(0, 80));
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await store.close();
  }
});

test("allowed origins are read as origins: a trailing slash is forgiven and a path is refused", () => {
  assert.deepEqual(originsOf("https://app.example/, http://localhost:5173"), [
    "https://app.example",
    "http://localhost:5173",
  ]);
  assert.equal(originsOf(undefined), undefined);
  assert.throws(() => originsOf("https://app.example/page"), /not an origin/);
});

test("a wallet signer whose key no longer signs for its account cannot cancel, though it once could", async () => {
  const { world, pool, clock } = setup();
  const [a] = world.keys as [Keypair];
  const wallet = Keypair.random();
  const rule = world.chain.smart.rules[0];
  assert.ok(rule);
  (rule.signers as unknown[]).push({ kind: "delegated", address: wallet.publicKey() });
  const first = world.smartDraft(T0);
  const second = world.smartDraft(T0 + 1);
  for (const p of [first, second]) {
    const made = await call(pool, "POST", "/v1/proposals", {
      draft: p.draft,
      proof: world.proof(p.proposal, a),
    });
    assert.equal(made.status, 201, JSON.stringify(made.json));
  }
  const target = (p: typeof first) => ({
    id: p.proposal.id,
    network: "testnet" as const,
    treasury: p.proposal.treasury,
  });
  const ok = await call(
    pool,
    "POST",
    `/v1/proposals/${first.proposal.id}/cancel`,
    signed("cancel", target(first), wallet, clock.t),
  );
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  world.chain.droppedMasterKeys.add(wallet.publicKey());
  const refused = await call(
    pool,
    "POST",
    `/v1/proposals/${second.proposal.id}/cancel`,
    signed("cancel", target(second), wallet, clock.t),
  );
  assert.equal(refused.status, 403, JSON.stringify(refused.json));
  assert.equal(refused.json.error.code, "not_a_signer");
  assert.match(refused.json.error.message, /can no longer sign for its own account/);
});

test("a wallet signer whose key no longer signs is refused for creating, for switching private reads and for widening a book, and the token it issued stops opening reads", async () => {
  const h = booksPool({ registrationsPerIpPerHour: 100 }, async () => ({ ok: true }));
  const { world, pool, clock } = h;
  const wallet = Keypair.random();
  const rule = world.chain.smart.rules[0];
  assert.ok(rule);
  (rule.signers as unknown[]).push({ kind: "delegated", address: wallet.publicKey() });
  const treasury = world.smartDraft().proposal.treasury;
  world.chain.oldest = 500;
  assert.equal((await call(pool, "POST", "/v1/treasuries", { treasury })).status, 200);
  const create = (at: number) => {
    const proposal = newProposal({
      kind: "smart",
      network: "testnet",
      creator: wallet.publicKey(),
      createdAt: at,
      chunks: [world.smartChunk],
      label: "test payout",
    });
    return call(pool, "POST", "/v1/proposals", {
      draft: draftOf(proposal),
      proof: world.proof(proposal, wallet),
    });
  };
  const access = (method: "POST" | "DELETE", action: "on" | "off" | "issue", target: string) => {
    clock.t += 1;
    const at = clock.t;
    const message = readAccessMessage(action, { network: "testnet", treasury, target, at });
    const path = action === "issue" ? "read-tokens" : "private";
    return call(pool, method, `/v1/treasuries/${treasury}/${path}`, {
      at,
      proof: signMessage(message, wallet),
      ...(action === "issue" ? { kind: "bearer", lifetimeSeconds: 86_400 } : {}),
    });
  };
  const widen = (from: number) => {
    clock.t += 1;
    const at = clock.t;
    const message = bookMessage({
      network: "testnet",
      treasury,
      fromLedger: from,
      creationTx: undefined,
      at,
    });
    return call(pool, "POST", "/v1/treasuries", {
      treasury,
      fromLedger: from,
      at,
      proof: signMessage(message, wallet),
    });
  };
  // While the key can sign, each of them is accepted.
  const firstCreate = await create(T0);
  assert.equal(firstCreate.status, 201, JSON.stringify(firstCreate.json));
  assert.equal((await access("POST", "on", "none")).status, 200);
  const issued = await access("POST", "issue", readTokenTarget("bearer", 86_400));
  assert.equal(issued.status, 201, JSON.stringify(issued.json));
  const token = issued.json.token as string;
  const read = () =>
    call(pool, "GET", `/v1/proposals?treasury=${treasury}`, undefined, {
      authorization: `Bearer ${token}`,
    }).then((r) => (r.json.items as unknown[]).length);
  assert.equal(await read(), 1, "the token opens the reads");
  world.chain.oldest = 100;
  assert.equal((await widen(300)).status, 200);
  // The account drops its key.
  world.chain.droppedMasterKeys.add(wallet.publicKey());
  for (const [what, answer] of [
    ["creating", await create(T0 + 5)],
    ["switching private reads off", await access("DELETE", "off", "none")],
    ["widening a book", await widen(250)],
  ] as const) {
    assert.equal(answer.status, 403, `${what}: ${JSON.stringify(answer.json)}`);
    assert.equal(answer.json.error.code, "not_a_signer", what);
    assert.match(answer.json.error.message, /can no longer sign for its own account/, what);
  }
  // The token: the recheck made a moment ago is reused, then the key's loss is seen.
  assert.equal(await read(), 1, "a check made a moment ago is reused");
  clock.t += 301;
  (world.chain.smart as { closeTime?: number }).closeTime = clock.t;
  assert.equal(
    await read(),
    0,
    "a token whose issuer's key can no longer sign opens nothing, as one whose issuer is gone",
  );
  const rows = await h.store.activeReadTokens(clock.t, 10, undefined);
  assert.equal(rows.length, 0, "and it is revoked, not only refused");
});

test("a renewal with a signature that does not verify costs no chain read and counts against the address", async () => {
  const { world, pool, store } = setup({ strangerProofsPerIpPerMinute: 2 });
  const [a, b] = world.keys as [Keypair, Keypair];
  const { proposal, draft } = world.smartDraft();
  await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  const ok = await call(pool, "POST", `/v1/proposals/${proposal.id}/approvals`, {
    session: world.smartSession(proposal, a),
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  // The approval stored for a is turned into a wallet's, the only kind that may be sent again.
  const stored = await store.get(proposal.id);
  assert.ok(stored);
  const marked = {
    ...stored.proposal,
    approvals: stored.proposal.approvals.map((x) =>
      x.data.scheme === "smart"
        ? { ...x, data: { ...x.data, approval: { ...x.data.approval, kind: "delegated" } } }
        : x,
    ),
  };
  await store.put({ ...stored, proposal: marked as typeof stored.proposal }, stored.version);
  let reads = 0;
  const real = world.chain.state.bind(world.chain);
  world.chain.state = async (...args) => {
    reads += 1;
    return real(...args);
  };
  // b's approval under a's name: the signature is not a's.
  const forged = { ...world.smartSession(proposal, b), signer: world.signerIdOf(a) };
  for (let i = 0; i < 2; i++) {
    const r = await call(pool, "POST", `/v1/proposals/${proposal.id}/approvals`, {
      session: forged,
    });
    assert.equal(r.json.error.code, "invalid_approval", JSON.stringify(r.json));
  }
  assert.equal(reads, 0, "nothing was read from the network for a forged renewal");
  const stopped = await call(pool, "POST", `/v1/proposals/${proposal.id}/approvals`, {
    session: forged,
  });
  assert.equal(stopped.status, 429, JSON.stringify(stopped.json));
});

type Make = (key: string | undefined) => Promise<PoolStore>;

async function sealedElsewhere(make: Make): Promise<void> {
  const world = makeWorld();
  const entry = (at: number) => {
    const p = openProposal(world.smartDraft(at).proposal, at);
    return { proposal: p, proof: world.proof(p, world.keys[0] as Keypair), updatedAt: at };
  };
  const treasury = entry(T0).proposal.treasury;
  const hook = (n: number) => ({
    id: `${n}`.padStart(32, "0"),
    network: "testnet" as const,
    treasury,
    url: `https://hooks${n}.example.com/x`,
    digest: `${n}`.padStart(64, "d"),
    fingerprint: `hooks.example.com/${`${n}`.padStart(10, "0")}`,
    format: "json" as const,
    events: [],
    labels: false,
    secret: `secret${n}`,
  });
  const sealed = await make("a".repeat(64));
  await sealed.upsertWebhook(hook(1), T0);
  await sealed.close();
  const other = await make("b".repeat(64));
  try {
    await other.upsertWebhook(hook(2), T0 + 1);
    await other.put(entry(T0 + 2), null);
    const listed = await other.webhooksOf("testnet", treasury);
    assert.equal(listed.length, 2, "the listing still answers");
    const lost = listed.find((h) => h.id === hook(1).id);
    assert.equal(lost?.status, "disabled");
    assert.equal(lost?.reason, UNSEALABLE);
    assert.match(UNSEALABLE, /POOL_SECRET_KEY/);
    const claimed = await other.claimDeliveries(T0 + 100, 10, 60);
    assert.deepEqual(
      claimed.map((c) => c.webhook.id),
      [hook(2).id],
      "the readable hook's delivery is claimed",
    );
    const after = await other.webhooksOf("testnet", treasury);
    assert.equal(after.find((h) => h.id === hook(1).id)?.status, "disabled");
  } finally {
    await other.close();
  }
}

async function onlyNewestNotices(make: Make): Promise<void> {
  const store = await make(undefined);
  try {
    const world = makeWorld();
    const treasury = openProposal(world.smartDraft(T0).proposal, T0).treasury;
    const extra = 15;
    for (let i = 0; i < NOTICES_KEPT + extra; i++) {
      const at = T0 + i * 2;
      if (i % 2 === 0) await store.enablePrivate("testnet", treasury, "GA", at, 1000);
      else await store.disablePrivate("testnet", treasury, at, "GA");
    }
    assert.equal((await store.eventMark("testnet", treasury)).count, NOTICES_KEPT + extra);
    await store.pruneEnded(T0 + 1);
    assert.equal(
      (await store.eventMark("testnet", treasury)).count,
      NOTICES_KEPT,
      "the newest are kept",
    );
  } finally {
    await store.close();
  }
}

const box = (key: string | undefined) => (key ? { secretBox: new SecretBox(key) } : {});

test("sqlite: a webhook sealed with another key is switched off with a reason and neither hides the others nor stops their deliveries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-seal-"));
  try {
    await sealedElsewhere(async (k) => new SqliteStore(join(dir, "pool.sqlite"), box(k)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sqlite: a treasury keeps only its newest notices whatever its flags, and the older ones go", async () => {
  await onlyNewestNotices(async (k) => new SqliteStore(":memory:", box(k)));
});

let pg: TestPostgres;
before(async () => {
  pg = await startTestPostgres();
});
after(async () => {
  await pg.stop();
});

test("postgres: a webhook sealed with another key is switched off with a reason and neither hides the others nor stops their deliveries", async () => {
  await pg.reset();
  await sealedElsewhere(async (k) => new PostgresStore(pg.url, 1, box(k)));
});

test("postgres: a treasury keeps only its newest notices whatever its flags, and the older ones go", async () => {
  await pg.reset();
  await onlyNewestNotices(async (k) => new PostgresStore(pg.url, 1, box(k)));
});
