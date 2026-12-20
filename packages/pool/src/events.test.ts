import assert from "node:assert/strict";
import { test } from "node:test";
import type { PoolEvent, Proposal } from "@motion-carried/core";
import { deriveEvents } from "./events.js";
import { type Loose, T0 } from "./test-support/fixtures.js";
import { call, setup, signed } from "./test-support/testkit.js";

const types = (events: readonly PoolEvent[]): string[] => events.map((e) => e.type).reverse();

test("every kind of transition writes its event, in the transaction that stores it, including the ones the sweep finds", async () => {
  const { world, pool, store } = setup({ refreshSeconds: 0 });
  const [a, b, c] = world.keys;
  assert.ok(a && b && c);
  const network = "testnet" as const;

  // Created, approved twice (ready on the second), executed through a hint.
  const one = world.smartDraft();
  const treasury = one.proposal.treasury;
  await call(pool, "POST", "/v1/proposals", {
    draft: one.draft,
    proof: world.proof(one.proposal, a),
  });
  for (const k of [b, c]) {
    await call(pool, "POST", `/v1/proposals/${one.proposal.id}/approvals`, {
      session: world.smartSession(one.proposal, k),
    });
  }
  const hash = "ab".repeat(32);
  world.chain.outcomes.set(hash, { state: "executed", ledger: 321 });
  await call(pool, "POST", `/v1/proposals/${one.proposal.id}/executions`, {
    chunk: 0,
    txHash: hash,
  });
  const first = await store.listEvents({ network, treasury, limit: 50 });
  assert.deepEqual(types(first), [
    "proposal.created",
    "approval.added",
    "approval.added",
    "proposal.ready",
    "proposal.executed",
  ]);
  const added = first.filter((e) => e.type === "approval.added").reverse();
  assert.deepEqual(
    added.map((e) => e.approvals),
    [
      { have: 1, need: 2 },
      { have: 2, need: 2 },
    ],
  );
  const executed = first[0];
  assert.equal(executed?.tx, hash);
  assert.equal(executed?.ledger, 321);
  assert.equal(executed?.short, one.proposal.id.slice(0, 8));
  assert.deepEqual(executed?.chunks, { done: 1, total: 1 });

  // Found by the sweep: a classic transaction someone else sent.
  const classic = world.classicDraft();
  await call(pool, "POST", "/v1/proposals", {
    draft: classic.draft,
    proof: world.proof(classic.proposal, a),
  });
  await call(pool, "POST", `/v1/proposals/${classic.proposal.id}/approvals`, {
    session: world.classicSession(classic.proposal, a),
  });
  const chunkHash = (classic.proposal.chunks[0] as unknown as { signable: { txHash: string } })
    .signable.txHash;
  world.chain.outcomes.set(chunkHash, { state: "executed", ledger: 9 });
  await pool.sweep();
  const found = (
    await store.listEvents({ network, treasury: classic.proposal.treasury, limit: 50 })
  )[0];
  assert.equal(found?.type, "proposal.executed");
  assert.equal(found?.tx, chunkHash);

  // Found by the sweep: an authorization used on chain without a verified transaction.
  const used = world.smartDraft(T0 + 5);
  await call(pool, "POST", "/v1/proposals", {
    draft: used.draft,
    proof: world.proof(used.proposal, a),
  });
  await call(pool, "POST", `/v1/proposals/${used.proposal.id}/approvals`, {
    session: world.smartSession(used.proposal, b),
  });
  world.chain.used.add(
    (used.proposal.chunks[0] as unknown as { signable: { digest: string } }).signable.digest,
  );
  await pool.sweep();
  const all = await store.listEvents({ network, treasury, limit: 50 });
  assert.ok(all.some((e) => e.proposal === used.proposal.id && e.type === "chunk.consumed"));

  // Cancelled by a signer, then invalidated (the account code changed) and expired, by the sweep.
  const cancelled = world.smartDraft(T0 + 10);
  await call(pool, "POST", "/v1/proposals", {
    draft: cancelled.draft,
    proof: world.proof(cancelled.proposal, a),
  });
  const target = { id: cancelled.proposal.id, network, treasury };
  assert.equal(
    (
      await call(pool, "POST", `/v1/proposals/${target.id}/cancel`, {
        ...signed("cancel", target, b),
      })
    ).status,
    200,
  );
  const stale = world.smartDraft(T0 + 20);
  await call(pool, "POST", "/v1/proposals", {
    draft: stale.draft,
    proof: world.proof(stale.proposal, a),
  });
  world.chain.smart = { ...world.chain.smart, wasmHash: "00".repeat(32) };
  await pool.sweep();
  world.chain.smart = { ...world.chain.smart, wasmHash: world.smartChunk.wasmHash };
  const late = world.smartDraft(T0 + 30);
  await call(pool, "POST", "/v1/proposals", {
    draft: late.draft,
    proof: world.proof(late.proposal, a),
  });
  world.chain.ledgerNow = world.smartChunk.expiryLedger + 1;
  await pool.sweep();
  const log = await store.listEvents({ network, treasury, limit: 100 });
  const of = (id: string): string[] => types(log.filter((e) => e.proposal === id));
  assert.deepEqual(of(cancelled.proposal.id), ["proposal.created", "proposal.cancelled"]);
  const invalidated = log.find(
    (e) => e.proposal === stale.proposal.id && e.type === "proposal.invalidated",
  );
  assert.ok(invalidated, "a permanent block is an invalidated event");
  assert.match(invalidated?.reason ?? "", /^[a-z0-9-]+$/, "with a short reason code");
  assert.ok(of(late.proposal.id).includes("proposal.expired"));

  // Ids are stable: deriving the same change again yields the same ids, and the store keeps one.
  const stored = (await store.get(one.proposal.id))?.proposal as Proposal;
  const again = deriveEvents(undefined, stored, T0, {});
  assert.equal(again[0]?.id, first.at(-1)?.id);

  // Nothing about money or people: no label, payee or amount appears anywhere in an event.
  const text = JSON.stringify(log);
  assert.ok(!text.includes("test payout"));
  assert.ok(!text.includes(world.keys[0]?.publicKey() ?? "?"));
});

test("a chunk of several is reported on its own, and the one that finishes the proposal as the proposal", () => {
  const { world } = setup();
  const { proposal } = world.smartDraft();
  const open: Proposal = {
    ...proposal,
    status: "executing",
    chunks: [0, 1, 2].map((i) => ({
      ...(proposal.chunks[0] as Proposal["chunks"][number]),
      index: i,
      state: "pending" as const,
    })),
  };
  const run = (indexes: number[], status: Proposal["status"]): Proposal => ({
    ...open,
    status,
    chunks: open.chunks.map((c) =>
      indexes.includes(c.index)
        ? {
            ...c,
            state: "executed" as const,
            txHash: `${c.index}`.repeat(64),
            ledger: 10 + c.index,
          }
        : c,
    ),
    history:
      status === "executed"
        ? [{ at: T0, from: "executing", to: "executed", event: "settle", note: "done" }]
        : [],
  });
  const afterFirst = deriveEvents(open, run([0], "executing"), T0 + 1);
  assert.deepEqual(
    afterFirst.map((e) => [e.type, e.chunks, e.tx?.[0]]),
    [["chunk.executed", { done: 1, total: 3 }, "0"]],
  );
  const finish = deriveEvents(run([0, 1], "executing"), run([0, 1, 2], "executed"), T0 + 2);
  assert.deepEqual(
    finish.map((e) => e.type),
    ["proposal.executed"],
  );
  assert.equal(finish[0]?.tx?.[0], "2");
  assert.equal(finish[0]?.chunks?.done, 3);
  const stopped = deriveEvents(
    run([0], "executing"),
    {
      ...run([0], "partially-executed"),
      history: [
        {
          at: T0,
          from: "executing",
          to: "partially-executed",
          event: "revalidate",
          note: "x",
          code: "signer-removed",
        },
      ],
    },
    T0 + 3,
  );
  assert.deepEqual(
    stopped.map((e) => [e.type, e.reason]),
    [["proposal.stopped", "signer-removed"]],
  );
});

function checkAtom(xml: string): { entries: Loose[]; feed: Loose } {
  // Well-formed: tags nest and close, entities are the five XML ones.
  const stack: string[] = [];
  for (const m of xml.matchAll(/<(\/?)([A-Za-z][\w:-]*)([^<>]*?)(\/?)>/g)) {
    const [, close, name, , self] = m;
    if (self) continue;
    if (close) assert.equal(stack.pop(), name, "tags nest");
    else stack.push(name as string);
  }
  assert.deepEqual(stack, [], "every tag closes");
  assert.ok(!/&(?!amp;|lt;|gt;|quot;|apos;)/.test(xml), "bare ampersand");
  assert.match(xml, /^<\?xml version="1\.0" encoding="utf-8"\?>/);
  assert.match(xml, /<feed xmlns="http:\/\/www\.w3\.org\/2005\/Atom">/);
  const rfc3339 = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
  const text = (block: string, tag: string): string | undefined =>
    new RegExp(`<${tag}(?: [^>]*)?>([^<]*)</${tag}>`).exec(block)?.[1];
  const head = xml.slice(0, xml.indexOf("<entry>") === -1 ? undefined : xml.indexOf("<entry>"));
  const feed = { id: text(head, "id"), title: text(head, "title"), updated: text(head, "updated") };
  assert.ok(feed.id?.startsWith("urn:motion-carried:feed:"));
  assert.ok(feed.title);
  assert.match(feed.updated ?? "", rfc3339);
  assert.match(
    head,
    /<author><name>[^<]+<\/name><\/author>/,
    "a feed without entry authors has one",
  );
  const entries = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map((m) => {
    const block = m[1] as string;
    const entry = {
      id: text(block, "id"),
      title: text(block, "title"),
      updated: text(block, "updated"),
      content: text(block, "content"),
    };
    assert.match(entry.id ?? "", /^urn:motion-carried:event:[0-9a-f]{32}$/);
    assert.ok(entry.title);
    assert.match(entry.updated ?? "", rfc3339);
    assert.ok(entry.content || /<link rel="alternate"/.test(block), "content or an alternate link");
    return entry;
  });
  assert.equal(new Set(entries.map((e) => e.id)).size, entries.length, "ids are unique");
  return { entries, feed };
}

test("the Atom feed is valid, numbers only, stable per event, and cheap to poll", async () => {
  const { world, pool } = setup({ refreshSeconds: 0 });
  const [a, b, c] = world.keys;
  assert.ok(a && b && c);
  const { proposal, draft } = world.smartDraft();
  const path = `/v1/treasuries/${proposal.treasury}/feed.atom`;
  const empty = await pool.handle(new Request(`http://pool.test${path}`));
  assert.equal(empty.status, 200);
  assert.match(empty.headers.get("content-type") ?? "", /^application\/atom\+xml/);
  assert.equal(checkAtom(await empty.text()).entries.length, 0);

  await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  for (const k of [b, c]) {
    await call(pool, "POST", `/v1/proposals/${proposal.id}/approvals`, {
      session: world.smartSession(proposal, k),
    });
  }
  const hash = "cd".repeat(32);
  world.chain.outcomes.set(hash, { state: "executed", ledger: 77 });
  await call(pool, "POST", `/v1/proposals/${proposal.id}/executions`, { chunk: 0, txHash: hash });

  const res = await pool.handle(new Request(`http://pool.test${path}`));
  const xml = await res.text();
  const { entries } = checkAtom(xml);
  assert.equal(entries.length, 5);
  assert.match(entries[0]?.title ?? "", /executed/);
  assert.match(xml, new RegExp(`href="https://stellar\\.expert/explorer/testnet/tx/${hash}"`));
  assert.ok(!xml.includes("test payout"), "labels never appear in the feed");
  assert.match(xml, /2 of 2 approvals/);

  const etag = res.headers.get("etag") ?? "";
  const cached = await pool.handle(
    new Request(`http://pool.test${path}`, { headers: { "if-none-match": etag } }),
  );
  assert.equal(cached.status, 304);
  const again = checkAtom(await (await pool.handle(new Request(`http://pool.test${path}`))).text());
  assert.deepEqual(
    again.entries.map((e) => e.id),
    entries.map((e) => e.id),
    "the same events keep their ids",
  );
  assert.equal((await call(pool, "GET", "/v1/treasuries/nope/feed.atom")).status, 400);
});

test("events live as long as their proposal: a pruned proposal takes its events and queued deliveries with it", async () => {
  const { world, pool, store, clock } = setup({}, { t: T0 });
  const a = world.keys[0];
  assert.ok(a);
  const { proposal, draft } = world.smartDraft();
  await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  world.chain.ledgerNow = world.smartChunk.expiryLedger + 1;
  await pool.sweep();
  const network = "testnet" as const;
  const before = await store.listEvents({ network, treasury: proposal.treasury, limit: 10 });
  assert.deepEqual(types(before), ["proposal.created", "proposal.expired"]);
  clock.t += 31 * 24 * 3600;
  assert.equal((await pool.sweep()).deleted, 1);
  assert.deepEqual(await store.listEvents({ network, treasury: proposal.treasury, limit: 10 }), []);
});
