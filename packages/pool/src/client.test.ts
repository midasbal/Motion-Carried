import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import {
  canonicalJson,
  draftOf,
  exportBundle,
  importBundle,
  newProposal,
  PoolClient,
  PoolError,
  PoolTampered,
  parseBundle,
  registerOnCreation,
  watchProposal,
} from "@motion-carried/core";
import { createPool, type Pool } from "./handlers.js";
import { SqliteStore } from "./sqlite.js";
import { type Loose, makeWorld, T0, type World } from "./test-support/fixtures.js";

const A_TREASURY = "GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR";

type Mutate = (url: string, json: Loose) => Loose;

function wire(pool: Pool, mutate?: Mutate): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    const res = await pool.handle(new Request(url, init as RequestInit), { ip: "10.0.0.2" });
    if (!mutate || (res.status !== 200 && res.status !== 201 && res.status !== 202)) return res;
    const json = await res.json();
    return new Response(JSON.stringify(mutate(url, json) ?? json), {
      status: res.status,
      headers: res.headers,
    });
  };
}

function boot(
  world: World = makeWorld(),
  mutate?: Mutate,
): { world: World; pool: Pool; client: PoolClient } {
  const pool = createPool({
    store: new SqliteStore(":memory:"),
    chain: world.chain,
    now: () => T0,
  });
  return {
    world,
    pool,
    client: new PoolClient({
      baseUrl: "http://pool.test",
      fetch: wire(pool, mutate),
      chain: false,
    }),
  };
}

test("the client creates, approves and reads back a verified proposal", async () => {
  const { world, client } = boot();
  const { proposal, draft } = world.smartDraft();
  const [a, b, c] = world.keys;
  assert.ok(a && b && c);
  const made = await client.create(draft, world.proof(proposal, a));
  assert.equal(made.proposal.status, "collecting");
  await client.postApprovals(proposal.id, world.smartSession(proposal, b));
  const ready = await client.postApprovals(proposal.id, world.smartSession(proposal, c));
  assert.equal(ready.proposal.status, "ready");
  const got = await client.fetch(proposal.id);
  assert.equal(got.proposal.approvals.length, 2);
  const unchanged = await client.get(proposal.id, { etag: `"${got.version}"` });
  assert.equal(unchanged.unchanged, true);
  const list = await client.list(world.smartChunk.account, { status: "open" });
  assert.equal(list.items[0]?.id, proposal.id);
  assert.equal((await client.health()).ok, true);
});

const tamperCases: { name: string; pattern: RegExp; change: (j: Loose, world: World) => void }[] = [
  {
    name: "a changed amount",
    pattern: /stated call differs|does not verify/,
    change: (j) => {
      const args = j.proposal.chunks[0].signable.call.args;
      args[2] = `${args[2].slice(0, -4)}AAAA`;
    },
  },
  {
    name: "a changed recipient",
    pattern: /stated call differs|does not verify/,
    change: (j) => {
      const args = j.proposal.chunks[0].signable.call.args;
      args[1] = args[2];
    },
  },
  {
    name: "a changed digest",
    pattern: /digest does not match/,
    change: (j) => {
      j.proposal.chunks[0].signable.digest = "11".repeat(32);
    },
  },
  {
    name: "a changed authorization entry",
    pattern: /does not verify/,
    change: (j) => {
      const e = j.proposal.chunks[0].signable.accountEntry as string;
      j.proposal.chunks[0].signable.accountEntry = `${e.slice(0, 40)}${e[40] === "A" ? "B" : "A"}${e.slice(41)}`;
    },
  },
  {
    name: "a changed id",
    pattern: /id does not match/,
    change: (j) => {
      j.proposal.id = "ab".repeat(32);
    },
  },
  {
    name: "a different proposal in place of the one asked for",
    pattern: /different proposal than the one asked for/,
    change: (j, world) => {
      const other = world.smartDraft(T0 + 99).proposal;
      j.proposal = { ...j.proposal, ...JSON.parse(canonicalJson(other)) };
    },
  },
  {
    name: "an altered approval",
    pattern: /approval by .* does not verify/,
    change: (j) => {
      j.proposal.approvals[0].data.approval.signature = "00".repeat(64);
    },
  },
  {
    name: "an approval moved to another signer",
    pattern: /different signer than the one who signed/,
    change: (j) => {
      j.proposal.approvals[0].signer =
        "delegated:GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR";
    },
  },
  {
    name: "a forged proposer proof",
    pattern: /proposer proof fails/,
    change: (j) => {
      j.proof.signature = "00".repeat(64);
    },
  },
  {
    name: "a status that contradicts the chunks",
    pattern: /status disagrees/,
    change: (j) => {
      j.proposal.status = "executed";
    },
  },
];

for (const t of tamperCases) {
  test(`a pool that serves ${t.name} is refused with a plain message`, async () => {
    const world = makeWorld();
    let tamper = false;
    const { client } = boot(world, (url, json) => {
      if (tamper && /\/v1\/proposals\/[0-9a-f]{64}$/.test(url)) {
        t.change(json, world);
        return json;
      }
      return undefined;
    });
    const { proposal, draft } = world.smartDraft();
    const [a, b] = world.keys;
    assert.ok(a && b);
    await client.create(draft, world.proof(proposal, a));
    await client.postApprovals(proposal.id, world.smartSession(proposal, b));
    tamper = true;
    await assert.rejects(
      () => client.fetch(proposal.id),
      (e: unknown) => {
        assert.ok(e instanceof PoolTampered, `expected PoolTampered, got ${String(e)}`);
        assert.match((e as Error).message, /refused/);
        assert.match((e as Error).message, t.pattern);
        return true;
      },
    );
  });
}

test("errors from the pool keep their code and a person's sentence, and an unreachable pool points to the export", async () => {
  const { world, client } = boot();
  const { proposal, draft } = world.smartDraft();
  await assert.rejects(
    () =>
      client.create(draft, {
        kind: "ed25519",
        publicKey: world.outsider.publicKey(),
        signature: "00".repeat(64),
      }),
    (e: unknown) => e instanceof PoolError && e.code === "proof_invalid" && /proof/.test(e.message),
  );
  await assert.rejects(
    () => client.fetch("ab".repeat(32)),
    (e: unknown) => e instanceof PoolError && e.code === "not_found",
  );
  await assert.rejects(
    () => client.fetch("nope"),
    (e: unknown) => e instanceof PoolError && e.code === "bad_request",
  );
  const down = new PoolClient({
    baseUrl: "http://pool.test",
    fetch: async () => {
      throw new Error("connect refused");
    },
  });
  await assert.rejects(() => down.fetch(proposal.id), /exported to a file/);
  const html = new PoolClient({
    baseUrl: "http://pool.test",
    fetch: async () => new Response("<html>", { status: 200 }),
  });
  await assert.rejects(() => html.fetch(proposal.id), /not JSON/);
});

test("watching a proposal calls back once per change and not for unchanged answers", async () => {
  const { world, client } = boot();
  const { proposal, draft } = world.smartDraft();
  const [a, b] = world.keys;
  assert.ok(a && b);
  await client.create(draft, world.proof(proposal, a));
  const seen: number[] = [];
  const stop = new AbortController();
  const done = watchProposal(client, proposal.id, {
    intervalMs: 5,
    signal: stop.signal,
    onChange: (v) => {
      seen.push(v.proposal.approvals.length);
      if (v.proposal.approvals.length === 1) stop.abort();
    },
  });
  await new Promise((r) => setTimeout(r, 40));
  await client.postApprovals(proposal.id, world.smartSession(proposal, b));
  await done;
  assert.deepEqual(seen, [0, 1]);
});

test("export and import: a collecting proposal moves to an empty pool and finishes there", async () => {
  const world = makeWorld();
  const one = boot(world);
  const two = boot(world);
  const { proposal, draft } = world.smartDraft();
  const [a, b, c] = world.keys;
  assert.ok(a && b && c);
  await one.client.create(draft, world.proof(proposal, a));
  await one.client.postApprovals(proposal.id, world.smartSession(proposal, b));
  const text = exportBundle(await one.client.fetch(proposal.id), T0);
  assert.ok(text.length < 100_000);
  const parsed = await parseBundle(text);
  assert.equal(parsed.proposal.approvals.length, 1);
  const { view, skipped } = await importBundle(two.client, text);
  assert.equal(skipped.length, 0);
  assert.equal(view.proposal.id, proposal.id);
  assert.equal(view.proposal.approvals.length, 1);
  const done = await two.client.postApprovals(proposal.id, world.smartSession(proposal, c));
  assert.equal(done.proposal.status, "ready");
  // The first pool never saw the second approval; the file is a copy, not a link.
  assert.equal((await one.client.fetch(proposal.id)).proposal.approvals.length, 1);
});

test("an approval proof survives export and import, and a signer who has left is reported, not imported", async () => {
  const world = makeWorld();
  const one = boot(world);
  const two = boot(world);
  const [a, b] = world.keys;
  assert.ok(a && b);
  const mine = newProposal({
    kind: "smart",
    network: "testnet",
    creator: world.signerIdOf(a),
    createdAt: T0,
    chunks: [world.smartChunk],
  });
  await one.client.create(
    draftOf(mine),
    { kind: "approval", signer: world.signerIdOf(a) },
    world.smartSession(mine, a),
  );
  await one.client.postApprovals(mine.id, world.smartSession(mine, b));
  const text = exportBundle(await one.client.fetch(mine.id), T0);
  world.chain.smart = {
    ...world.chain.smart,
    rules: world.chain.smart.rules.map((r) => ({
      ...r,
      signers: r.signers.filter((_, i) => i !== 1),
      signerIds: (r.signerIds ?? []).filter((_, i) => i !== 1),
    })),
  };
  const { view, skipped } = await importBundle(two.client, text);
  assert.equal(view.proposal.approvals.length, 1);
  assert.equal(skipped.length, 1);
  assert.match(skipped[0]?.reason ?? "", /not a current signer/);
});

test("a bundle that was edited, truncated or is not a bundle is refused, and a started proposal is not imported", async () => {
  const world = makeWorld();
  const one = boot(world);
  const two = boot(world);
  const { proposal, draft } = world.smartDraft();
  const [a, b, c] = world.keys;
  assert.ok(a && b && c);
  await one.client.create(draft, world.proof(proposal, a));
  await one.client.postApprovals(proposal.id, world.smartSession(proposal, b));
  await one.client.postApprovals(proposal.id, world.smartSession(proposal, c));
  const text = exportBundle(await one.client.fetch(proposal.id), T0);
  await assert.rejects(() => parseBundle(text.slice(0, text.length - 20)), /not a proposal file/);
  await assert.rejects(() => parseBundle("{}"), /not a Motion Carried proposal file/);
  await assert.rejects(
    () => parseBundle(text.replace(/"signature":"[0-9a-f]{4}/, '"signature":"0000')),
    PoolTampered,
  );
  world.chain.outcomes.set("aa".repeat(32), { state: "executed", ledger: 9 });
  await one.client.recordExecution(proposal.id, 0, "aa".repeat(32));
  const started = exportBundle(await one.client.fetch(proposal.id), T0);
  await assert.rejects(() => importBundle(two.client, started), /already started to execute/);
});

test("the client refuses a pool that goes back to an older version, and a payment the chain does not show", async () => {
  const world = makeWorld();
  const pool = createPool({
    store: new SqliteStore(":memory:"),
    chain: world.chain,
    now: () => T0,
  });
  const { proposal, draft } = world.smartDraft();
  const [a, b, c] = world.keys;
  assert.ok(a && b && c);
  const plain = new PoolClient({ baseUrl: "http://pool.test", fetch: wire(pool), chain: false });
  await plain.create(draft, world.proof(proposal, a));
  const second = await plain.postApprovals(proposal.id, world.smartSession(proposal, b));

  // A relay that replays version 1 after the client has seen version 2.
  const stale = await pool.handle(new Request(`http://pool.test/v1/proposals/${proposal.id}`));
  const fresh = (await stale.json()) as Loose;
  const replay = new PoolClient({
    baseUrl: "http://pool.test",
    fetch: async (input, init) => {
      const r = await pool.handle(new Request(String(input), init as RequestInit));
      const j = (await r.json()) as Loose;
      if (String(input).endsWith(`/${proposal.id}`) && init?.method !== "POST") j.version = 1;
      return new Response(JSON.stringify(j), { status: r.status });
    },
  });
  await replay.postApprovals(proposal.id, world.smartSession(proposal, c));
  await assert.rejects(() => replay.fetch(proposal.id), /went backwards/);
  assert.ok(second.version >= 2 && fresh.version >= 2);

  // A pool that calls a chunk paid while the chain says otherwise.
  const lying = new PoolClient({
    baseUrl: "http://pool.test",
    chain: {
      network: world.chain.network,
      readers: {
        rpc: {
          getTransaction: async () => ({ status: "FAILED", envelopeXdr: undefined }),
        } as never,
      },
    },
    fetch: async (input, init) => {
      const r = await pool.handle(new Request(String(input), init as RequestInit));
      const j = (await r.json()) as Loose;
      if (j.proposal) {
        j.proposal.chunks[0].state = "executed";
        j.proposal.chunks[0].txHash = "ab".repeat(32);
        j.proposal.chunks[0].ledger = 5;
        j.proposal.status = "executed";
      }
      return new Response(JSON.stringify(j), { status: r.status });
    },
  });
  await assert.rejects(() => lying.fetch(proposal.id), PoolTampered);
});

test("an executed chunk the chain has never seen is refused; one the RPC cannot look up is shown as unverified", async () => {
  const world = makeWorld();
  const pool = createPool({
    store: new SqliteStore(":memory:"),
    chain: world.chain,
    now: () => T0,
  });
  const { proposal, draft } = world.smartDraft();
  const [a] = world.keys;
  assert.ok(a);
  await new PoolClient({ baseUrl: "http://pool.test", fetch: wire(pool), chain: false }).create(
    draft,
    world.proof(proposal, a),
  );
  /** A pool that calls chunk 1 paid at `ledger` with a made-up hash, read through an RPC that answers `rpc`. */
  const through = (rpc: unknown, ledger: number) =>
    new PoolClient({
      baseUrl: "http://pool.test",
      chain: { network: world.chain.network, readers: { rpc: rpc as never } },
      fetch: async (input, init) => {
        const r = await pool.handle(new Request(String(input), init as RequestInit));
        const j = (await r.json()) as Loose;
        if (j.proposal) {
          j.proposal.chunks[0].state = "executed";
          j.proposal.chunks[0].txHash = "cd".repeat(32);
          j.proposal.chunks[0].ledger = ledger;
          j.proposal.status = "executed";
          j.unverified = [{ chunk: 0, reason: "the pool says it is fine" }];
        }
        return new Response(JSON.stringify(j), { status: r.status });
      },
    });
  const notFound = (oldestLedger: number) => ({
    getTransaction: async () => ({ status: "NOT_FOUND", oldestLedger, oldestLedgerCloseTime: 1 }),
  });
  // Inside what the RPC remembers, an unknown hash is a made-up payment.
  await assert.rejects(() => through(notFound(100), 5_000).fetch(proposal.id), PoolTampered);
  // Older than what it remembers: shown, but unverified, and the pool's own note about it is dropped.
  const old = await through(notFound(10_000), 5_000).fetch(proposal.id);
  assert.equal(old.unverified?.length, 1);
  assert.match(old.unverified?.[0]?.reason ?? "", /older than what the Soroban RPC keeps/);
  // A network that cannot be read never counts as confirmation.
  const down = await through(
    {
      getTransaction: async () => {
        throw new Error("connection refused");
      },
    },
    5_000,
  ).fetch(proposal.id);
  assert.equal(down.unverified?.length, 1);
  assert.match(down.unverified?.[0]?.reason ?? "", /could not be read/);
  // A pool that never says anything about unchecked chunks shows none.
  const plain = new PoolClient({ baseUrl: "http://pool.test", fetch: wire(pool), chain: false });
  assert.equal((await plain.fetch(proposal.id)).unverified, undefined);
});

// ---------------------------------------------------------------- a pool that stalls or sends too much

test("a pool that never answers is given up on after the time limit, with the way out named", async () => {
  const server = createServer(() => {
    // Accepts the request and never answers.
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  try {
    const client = new PoolClient({
      baseUrl: `http://127.0.0.1:${port}`,
      timeoutMs: 200,
      chain: false,
    });
    const started = Date.now();
    await assert.rejects(
      () => client.fetch("ab".repeat(32)),
      (e: unknown) =>
        e instanceof PoolError &&
        e.code === "chain_unavailable" &&
        /cannot be reached/.test(e.message),
    );
    assert.ok(Date.now() - started < 3000, "it did not wait for the pool");
    const feed = client.feed(A_TREASURY);
    await assert.rejects(feed, /cannot be reached/);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test("an answer larger than the limit is refused as tampered, announced or not", async () => {
  const body = "x".repeat(5000);
  const announced = new PoolClient({
    baseUrl: "http://pool.test",
    maxResponseBytes: 1000,
    chain: false,
    fetch: async () => new Response(body, { status: 200, headers: { "content-length": "5000" } }),
  });
  await assert.rejects(() => announced.fetch("ab".repeat(32)), PoolTampered);
  const streamed = new PoolClient({
    baseUrl: "http://pool.test",
    maxResponseBytes: 1000,
    chain: false,
    fetch: async () =>
      new Response(
        new ReadableStream({
          pull(c) {
            c.enqueue(new TextEncoder().encode("x".repeat(400)));
          },
        }),
        { status: 200 },
      ),
  });
  await assert.rejects(() => streamed.fetch("ab".repeat(32)), PoolTampered);
});

test("registering a new treasury with a pool that is full or busy fails with the pool's own sentence, which the setup records", async () => {
  const world = makeWorld();
  const pool = createPool({
    store: new SqliteStore(":memory:"),
    chain: world.chain,
    now: () => T0,
    books: {
      env: { network: world.chain.network, horizon: {} as never, now: () => T0 },
      inspect: async () => ({ ok: true }),
    },
    limits: { maxTreasuries: 0 },
  });
  const client = new PoolClient({ baseUrl: "http://pool.test", fetch: wire(pool), chain: false });
  const hook = registerOnCreation(client);
  await assert.rejects(
    () =>
      hook({
        account: world.classicAccount.publicKey(),
        startLedger: 5,
        creationTx: "ab".repeat(32),
      }),
    (e: unknown) => e instanceof PoolError && e.code === "too_large" && /is full/.test(e.message),
  );
  const busy = new PoolClient({
    baseUrl: "http://pool.test",
    chain: false,
    fetch: async () =>
      new Response(
        JSON.stringify({
          error: {
            code: "rate_limited",
            message: "Too many registrations. Try again in a minute.",
          },
        }),
        {
          status: 429,
          headers: { "retry-after": "60", "content-type": "application/json" },
        },
      ),
  });
  await assert.rejects(
    () =>
      registerOnCreation(busy)({
        account: "C".padEnd(56, "A"),
        startLedger: 5,
        creationTx: "ab".repeat(32),
      }),
    (e: unknown) => e instanceof PoolError && e.code === "rate_limited",
  );
});
