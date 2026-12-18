import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalJson } from "@motion-carried/core";
import { type Loose, makeWorld, T0, type World } from "./fixtures.js";
import { createPool, type Pool, type RuntimeLimits } from "./handlers.js";
import { SqliteStore } from "./sqlite.js";

interface Answer {
  status: number;
  json: Loose;
  headers: Headers;
}

async function call(
  pool: Pool,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Answer> {
  const res = await pool.handle(
    new Request(`http://pool.test${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      ...(body === undefined
        ? {}
        : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    }),
    { ip: "10.0.0.1" },
  );
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined, headers: res.headers };
}

function setup(
  limits: Partial<RuntimeLimits> = {},
  clock = { t: T0 },
): { world: World; pool: Pool; store: SqliteStore; clock: { t: number } } {
  const world = makeWorld();
  const store = new SqliteStore(":memory:");
  const pool = createPool({ store, chain: world.chain, now: () => clock.t, limits });
  return { world, pool, store, clock };
}

test("a signer creates a proposal with a message signature, and anyone can read it back", async () => {
  const { world, pool } = setup();
  const { proposal, draft } = world.smartDraft();
  const key = world.keys[0];
  assert.ok(key);
  const made = await call(pool, "POST", "/v1/proposals", {
    draft,
    proof: world.proof(proposal, key),
  });
  assert.equal(made.status, 201);
  assert.equal(made.json.proposal.status, "collecting");
  assert.equal(made.json.proposal.id, proposal.id);
  assert.equal(made.json.proposal.approvals.length, 0);
  const etag = made.headers.get("etag") ?? "";
  assert.match(etag, /^"1"$/);
  const got = await call(pool, "GET", `/v1/proposals/${proposal.id}`);
  assert.equal(got.status, 200);
  assert.equal(canonicalJson(got.json.proposal), canonicalJson(made.json.proposal));
  const again = await call(pool, "GET", `/v1/proposals/${proposal.id}`, undefined, {
    "if-none-match": etag,
  });
  assert.equal(again.status, 304);
  // Creating the same proposal again changes nothing.
  const twice = await call(pool, "POST", "/v1/proposals", {
    draft,
    proof: world.proof(proposal, key),
  });
  assert.equal(twice.status, 200);
  assert.equal(twice.json.version, 1);
});

test("creation refuses a non-signer, a bad proof, a missing proof and a changed draft", async () => {
  const { world, pool } = setup();
  const { proposal, draft } = world.smartDraft();
  const [a, b] = world.keys;
  assert.ok(a && b);
  const outsider = await call(pool, "POST", "/v1/proposals", {
    draft: { ...draft, creator: world.outsider.publicKey() },
    proof: world.proof({ ...proposal, creator: world.outsider.publicKey() }, world.outsider),
  });
  assert.equal(
    outsider.status,
    422,
    "the changed creator changes the id, so the draft no longer matches",
  );
  const rebuilt = world.smartDraft();
  const outsiderOwn = await call(pool, "POST", "/v1/proposals", {
    draft: rebuilt.draft,
    proof: world.proof(rebuilt.proposal, world.outsider),
  });
  assert.equal(outsiderOwn.status, 401, "a proof by a key other than the creator is not a proof");
  // A creator who is not a signer: the proposal is built with the outsider as creator.
  const { newProposal, draftOf } = await import("@motion-carried/core");
  const mine = newProposal({
    kind: "smart",
    network: "testnet",
    creator: world.outsider.publicKey(),
    createdAt: T0,
    chunks: [world.smartChunk],
  });
  const notSigner = await call(pool, "POST", "/v1/proposals", {
    draft: draftOf(mine),
    proof: world.proof(mine, world.outsider),
  });
  assert.equal(notSigner.status, 403);
  assert.equal(notSigner.json.error.code, "not_a_signer");
  const forged = { ...world.proof(proposal, a), signature: "00".repeat(64) };
  const bad = await call(pool, "POST", "/v1/proposals", { draft, proof: forged });
  assert.equal(bad.status, 401);
  assert.equal(bad.json.error.code, "proof_invalid");
  const none = await call(pool, "POST", "/v1/proposals", { draft });
  assert.equal(none.status, 401);
  assert.equal(none.json.error.code, "proof_required");
  const tampered = structuredClone(draft) as Loose;
  tampered.chunks[0].digest = "11".repeat(32);
  const dig = await call(pool, "POST", "/v1/proposals", {
    draft: tampered,
    proof: world.proof(proposal, a),
  });
  assert.equal(dig.status, 422);
  assert.match(dig.json.error.message, /digest/);
  const wrongId = await call(pool, "POST", "/v1/proposals", {
    draft: { ...draft, id: "ab".repeat(32) },
    proof: world.proof(proposal, a),
  });
  assert.equal(wrongId.status, 422);
});

test("creation refuses oversize bodies, long labels, bad clocks, other networks and far expiries", async () => {
  const { world, pool, clock } = setup();
  const { proposal, draft } = world.smartDraft();
  const key = world.keys[0];
  assert.ok(key);
  const big = await call(pool, "POST", "/v1/proposals", "x".repeat(300 * 1024));
  assert.equal(big.status, 413);
  const junk = await call(pool, "POST", "/v1/proposals", "not json");
  assert.equal(junk.status, 400);
  const label = await call(pool, "POST", "/v1/proposals", {
    draft: { ...draft, label: "x".repeat(201) },
    proof: world.proof(proposal, key),
  });
  assert.equal(label.status, 413);
  const net = await call(pool, "POST", "/v1/proposals", {
    draft: { ...draft, network: "mainnet" },
    proof: world.proof(proposal, key),
  });
  assert.equal(net.status, 400);
  clock.t = T0 + 3600;
  const skew = await call(pool, "POST", "/v1/proposals", {
    draft,
    proof: world.proof(proposal, key),
  });
  assert.equal(skew.status, 422);
  assert.match(skew.json.error.message, /clock/);
  clock.t = T0;
  world.chain.ledgerNow = world.smartChunk.expiryLedger + 10;
  const late = await call(pool, "POST", "/v1/proposals", {
    draft,
    proof: world.proof(proposal, key),
  });
  assert.equal(late.status, 422);
  assert.match(late.json.error.message, /too soon/);
});

test("approvals: valid ones are counted until ready; forged, outside, duplicate and partial ones are refused", async () => {
  const { world, pool } = setup();
  const { proposal, draft } = world.smartDraft();
  const [a, b, c] = world.keys;
  assert.ok(a && b && c);
  await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  const path = `/v1/proposals/${proposal.id}/approvals`;
  const sb = world.smartSession(proposal, b);
  const first = await call(pool, "POST", path, { session: sb });
  assert.equal(first.status, 200);
  assert.equal(first.json.proposal.status, "collecting");
  assert.equal(first.json.version, 2);
  const dup = await call(pool, "POST", path, { session: sb });
  assert.equal(dup.status, 409);
  const outside = await call(pool, "POST", path, {
    session: world.smartSession(proposal, world.outsider),
  });
  assert.equal(outside.status, 403);
  assert.equal(outside.json.error.code, "not_a_signer");
  const forged = world.smartSession(proposal, c) as Loose;
  forged.approvals[0].approval.signature = "00".repeat(64);
  const bad = await call(pool, "POST", path, { session: forged });
  assert.equal(bad.status, 422);
  assert.equal(bad.json.error.code, "invalid_approval");
  const other = world.smartSession(proposal, c) as Loose;
  other.signer = world.signerIdOf(a);
  const swapped = await call(pool, "POST", path, { session: other });
  assert.ok(
    [403, 422, 409].includes(swapped.status),
    "an approval filed under another signer's name is refused",
  );
  const none = await call(pool, "POST", path, {
    session: { signer: world.signerIdOf(c), approvals: [] },
  });
  assert.equal(none.status, 422);
  const second = await call(pool, "POST", path, { session: world.smartSession(proposal, c) });
  assert.equal(second.status, 200);
  assert.equal(second.json.proposal.status, "ready");
  assert.equal(second.json.proposal.approvals.length, 2);
});

test("an approval proof both authenticates the creator and counts as the first approval", async () => {
  const { world, pool } = setup();
  const { proposal, draft } = world.smartDraft();
  const a = world.keys[0];
  assert.ok(a);
  const session = world.smartSession(proposal, a);
  const noSession = await call(pool, "POST", "/v1/proposals", {
    draft,
    proof: { kind: "approval", signer: world.signerIdOf(a) },
  });
  assert.equal(
    noSession.status,
    401,
    "the creator's id is the key, not the signer id, so the proof names the wrong creator",
  );
  const { newProposal, draftOf } = await import("@motion-carried/core");
  const mine = newProposal({
    kind: "smart",
    network: "testnet",
    creator: world.signerIdOf(a),
    createdAt: T0,
    chunks: [world.smartChunk],
  });
  const proof = { kind: "approval" as const, signer: world.signerIdOf(a) };
  const missing = await call(pool, "POST", "/v1/proposals", { draft: draftOf(mine), proof });
  assert.equal(missing.status, 401);
  const forged = structuredClone(session) as Loose;
  forged.approvals[0].approval.signature = "00".repeat(64);
  const bad = await call(pool, "POST", "/v1/proposals", {
    draft: draftOf(mine),
    proof,
    session: forged,
  });
  assert.equal(bad.status, 422);
  const ok = await call(pool, "POST", "/v1/proposals", { draft: draftOf(mine), proof, session });
  assert.equal(ok.status, 201);
  assert.equal(ok.json.proposal.approvals.length, 1);
  const outsiderProof = { kind: "approval" as const, signer: world.signerIdOf(world.outsider) };
  const outsiderMine = newProposal({
    kind: "smart",
    network: "testnet",
    creator: outsiderProof.signer,
    createdAt: T0 + 1,
    chunks: [world.smartChunk],
  });
  const out = await call(pool, "POST", "/v1/proposals", {
    draft: draftOf(outsiderMine),
    proof: outsiderProof,
    session: world.smartSession(outsiderMine, world.outsider),
  });
  assert.equal(out.status, 403);
});

test("a removed signer's approval is refused, and an executed chunk is recorded only after the chain confirms it", async () => {
  const { world, pool } = setup();
  const { proposal, draft } = world.smartDraft();
  const [a, b, c] = world.keys;
  assert.ok(a && b && c);
  await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  const hash = "ab".repeat(32);
  const early = await call(pool, "POST", `/v1/proposals/${proposal.id}/executions`, {
    chunk: 0,
    txHash: hash,
  });
  assert.equal(
    early.status,
    200 + 209,
    "without approvals the pool refuses to record a payment with 409",
  );
  await call(pool, "POST", `/v1/proposals/${proposal.id}/approvals`, {
    session: world.smartSession(proposal, b),
  });
  await call(pool, "POST", `/v1/proposals/${proposal.id}/approvals`, {
    session: world.smartSession(proposal, c),
  });
  const badChunk = await call(pool, "POST", `/v1/proposals/${proposal.id}/executions`, {
    chunk: 5,
    txHash: hash,
  });
  assert.equal(badChunk.status, 400);
  const badHash = await call(pool, "POST", `/v1/proposals/${proposal.id}/executions`, {
    chunk: 0,
    txHash: "xyz",
  });
  assert.equal(badHash.status, 400);
  const pending = await call(pool, "POST", `/v1/proposals/${proposal.id}/executions`, {
    chunk: 0,
    txHash: hash,
  });
  assert.equal(pending.status, 202);
  assert.equal(pending.json.view.proposal.chunks[0].state, "submitted");
  assert.equal(pending.json.view.proposal.status, "executing");
  world.chain.outcomes.set("cd".repeat(32), {
    state: "mismatch",
    reason: "That transaction does not carry this chunk's authorization",
  });
  const wrong = await call(pool, "POST", `/v1/proposals/${proposal.id}/executions`, {
    chunk: 0,
    txHash: "cd".repeat(32),
  });
  assert.equal(wrong.status, 400);
  assert.match(wrong.json.error.message, /does not carry/);
  world.chain.outcomes.set(hash, { state: "executed", ledger: 123 });
  const done = await call(pool, "POST", `/v1/proposals/${proposal.id}/executions`, {
    chunk: 0,
    txHash: hash,
  });
  assert.equal(done.status, 200);
  assert.equal(done.json.state, "executed");
  assert.equal(done.json.view.proposal.status, "executed");
  assert.equal(done.json.view.proposal.chunks[0].ledger, 123);
  const repeat = await call(pool, "POST", `/v1/proposals/${proposal.id}/executions`, {
    chunk: 0,
    txHash: hash,
  });
  assert.equal(repeat.status, 200);
  const late = await call(pool, "POST", `/v1/proposals/${proposal.id}/approvals`, {
    session: world.smartSession(proposal, a),
  });
  assert.equal(late.status, 409);
});

test("a reading of a submitted chunk settles it from the chain, and a stale one is released", async () => {
  const { world, pool, clock } = setup({ refreshSeconds: 0 });
  const { proposal, draft } = world.smartDraft();
  const [a, b, c] = world.keys;
  assert.ok(a && b && c);
  await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  for (const k of [b, c])
    await call(pool, "POST", `/v1/proposals/${proposal.id}/approvals`, {
      session: world.smartSession(proposal, k),
    });
  const hash = "ef".repeat(32);
  await call(pool, "POST", `/v1/proposals/${proposal.id}/executions`, { chunk: 0, txHash: hash });
  clock.t += 601;
  clock.t += 1;
  const released = await call(pool, "GET", `/v1/proposals/${proposal.id}`);
  assert.equal(
    released.json.proposal.chunks[0].state,
    "pending",
    "never reached the chain and past its deadline",
  );
  await call(pool, "POST", `/v1/proposals/${proposal.id}/executions`, { chunk: 0, txHash: hash });
  world.chain.outcomes.set(hash, { state: "executed", ledger: 77 });
  clock.t += 1;
  const settled = await call(pool, "GET", `/v1/proposals/${proposal.id}`);
  assert.equal(settled.json.proposal.status, "executed");
});

test("listing is by treasury, newest first, filterable, paged by cursor and cheap to poll", async () => {
  const { world, pool } = setup({ createsPerTreasuryPerHour: 100 });
  const a = world.keys[0];
  assert.ok(a);
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) {
    const { proposal, draft } = world.smartDraft(T0 + i);
    ids.push(proposal.id);
    await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  }
  const treasury = world.smartChunk.account;
  const page1 = await call(pool, "GET", `/v1/proposals?treasury=${treasury}&limit=2`);
  assert.equal(page1.status, 200);
  assert.deepEqual(
    page1.json.items.map((i: Loose) => i.id),
    [ids[4], ids[3]],
  );
  assert.ok(page1.json.next);
  const page2 = await call(
    pool,
    "GET",
    `/v1/proposals?treasury=${treasury}&limit=2&cursor=${page1.json.next}`,
  );
  assert.deepEqual(
    page2.json.items.map((i: Loose) => i.id),
    [ids[2], ids[1]],
  );
  const page3 = await call(
    pool,
    "GET",
    `/v1/proposals?treasury=${treasury}&limit=2&cursor=${page2.json.next}`,
  );
  assert.deepEqual(
    page3.json.items.map((i: Loose) => i.id),
    [ids[0]],
  );
  assert.equal(page3.json.next, undefined);
  const none = await call(pool, "GET", `/v1/proposals?treasury=${treasury}&status=executed`);
  assert.equal(none.json.items.length, 0);
  const open = await call(pool, "GET", `/v1/proposals?treasury=${treasury}&status=open`);
  assert.equal(open.json.items.length, 5);
  assert.equal(open.json.items[0].chunks, 1);
  const etag = open.headers.get("etag") ?? "";
  const same = await call(
    pool,
    "GET",
    `/v1/proposals?treasury=${treasury}&status=open`,
    undefined,
    { "if-none-match": etag },
  );
  assert.equal(same.status, 304);
  assert.equal(
    (await call(pool, "GET", `/v1/proposals?treasury=${treasury}&status=nonsense`)).status,
    400,
  );
  assert.equal(
    (await call(pool, "GET", `/v1/proposals?treasury=${treasury}&limit=500`)).status,
    400,
  );
  assert.equal((await call(pool, "GET", `/v1/proposals?treasury=nope`)).status, 400);
  assert.equal(
    (await call(pool, "GET", `/v1/proposals?treasury=${treasury}&cursor=%%%`)).status,
    400,
  );
});

test("rate limits: per address, per treasury creations, and open proposals per treasury", async () => {
  const lim = setup({ writesPerIpPerMinute: 3 });
  const { world, pool, clock } = lim;
  const a = world.keys[0];
  assert.ok(a);
  const one = world.smartDraft();
  for (let i = 0; i < 3; i++)
    await call(pool, "POST", "/v1/proposals", {
      draft: one.draft,
      proof: world.proof(one.proposal, a),
    });
  const blocked = await call(pool, "POST", "/v1/proposals", {
    draft: one.draft,
    proof: world.proof(one.proposal, a),
  });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.json.error.code, "rate_limited");
  assert.ok(Number(blocked.headers.get("retry-after")) >= 1);
  clock.t += 61;
  assert.equal(
    (
      await call(pool, "POST", "/v1/proposals", {
        draft: one.draft,
        proof: world.proof(one.proposal, a),
      })
    ).status,
    200,
  );

  const per = setup({ createsPerTreasuryPerHour: 2 });
  const k = per.world.keys[0];
  assert.ok(k);
  const outcomes: number[] = [];
  for (let i = 0; i < 3; i++) {
    const d = per.world.smartDraft(T0 + i);
    outcomes.push(
      (
        await call(per.pool, "POST", "/v1/proposals", {
          draft: d.draft,
          proof: per.world.proof(d.proposal, k),
        })
      ).status,
    );
  }
  assert.deepEqual(outcomes, [201, 201, 429]);

  const cap = setup({ openPerTreasury: 1 });
  const capKey = cap.world.keys[0];
  assert.ok(capKey);
  const d1 = cap.world.smartDraft(T0);
  const d2 = cap.world.smartDraft(T0 + 1);
  assert.equal(
    (
      await call(cap.pool, "POST", "/v1/proposals", {
        draft: d1.draft,
        proof: cap.world.proof(d1.proposal, capKey),
      })
    ).status,
    201,
  );
  const over = await call(cap.pool, "POST", "/v1/proposals", {
    draft: d2.draft,
    proof: cap.world.proof(d2.proposal, capKey),
  });
  assert.equal(over.status, 409);
  assert.match(over.json.error.message, /open proposals/);
});

test("the sweep expires proposals past their ledger, and old finished ones are deleted", async () => {
  const { world, pool, store, clock } = setup({}, { t: T0 });
  const a = world.keys[0];
  assert.ok(a);
  const { proposal, draft } = world.smartDraft();
  await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  world.chain.ledgerNow = world.smartChunk.expiryLedger + 1;
  const first = await pool.sweep();
  assert.equal(first.checked, 1);
  const got = await call(pool, "GET", `/v1/proposals/${proposal.id}`);
  assert.equal(got.json.proposal.status, "expired");
  clock.t += 31 * 24 * 3600;
  const second = await pool.sweep();
  assert.equal(second.deleted, 1);
  assert.equal((await store.stats()).proposals, 0);
});

test("the chain being unreachable is a plain 503 for writes, and reads still serve what is stored", async () => {
  const { world, pool } = setup();
  const a = world.keys[0];
  assert.ok(a);
  const { proposal, draft } = world.smartDraft();
  world.chain.failReads = true;
  const down = await call(pool, "POST", "/v1/proposals", {
    draft,
    proof: world.proof(proposal, a),
  });
  assert.equal(down.status, 503);
  assert.equal(down.json.error.code, "chain_unavailable");
  world.chain.failReads = false;
  await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  world.chain.failReads = true;
  const got = await call(pool, "GET", `/v1/proposals/${proposal.id}`);
  assert.equal(got.status, 200);
  const health = await call(pool, "GET", "/v1/health");
  assert.equal(health.status, 200);
  assert.equal(health.json.ledger, undefined);
  assert.equal(health.json.proposals, 1);
});

test("classic proposals use the same API: a G signer creates, two approve, it is ready", async () => {
  const { world, pool } = setup();
  const { proposal, draft } = world.classicDraft();
  const [a, b] = world.keys;
  assert.ok(a && b);
  const made = await call(pool, "POST", "/v1/proposals", {
    draft,
    proof: world.proof(proposal, a),
  });
  assert.equal(made.status, 201);
  const out = await call(pool, "POST", `/v1/proposals/${proposal.id}/approvals`, {
    session: world.classicSession(proposal, world.outsider),
  });
  assert.equal(out.status, 403);
  await call(pool, "POST", `/v1/proposals/${proposal.id}/approvals`, {
    session: world.classicSession(proposal, a),
  });
  const ready = await call(pool, "POST", `/v1/proposals/${proposal.id}/approvals`, {
    session: world.classicSession(proposal, b),
  });
  assert.equal(ready.json.proposal.status, "ready");
  assert.equal((await call(pool, "GET", "/v1/nothing")).status, 404);
  assert.equal((await call(pool, "OPTIONS", "/v1/proposals")).status, 204);
});

test("two requests recording the same execution at once both succeed and the chunk is settled once", async () => {
  const { world, pool } = setup();
  const { proposal, draft } = world.smartDraft();
  const [a, b, c] = world.keys;
  assert.ok(a && b && c);
  await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  for (const k of [b, c]) {
    await call(pool, "POST", `/v1/proposals/${proposal.id}/approvals`, {
      session: world.smartSession(proposal, k),
    });
  }
  const hash = "12".repeat(32);
  world.chain.outcomes.set(hash, { state: "executed", ledger: 55 });
  const path = `/v1/proposals/${proposal.id}/executions`;
  const both = await Promise.all([
    call(pool, "POST", path, { chunk: 0, txHash: hash }),
    call(pool, "POST", path, { chunk: 0, txHash: hash }),
    pool.sweep(),
  ]);
  assert.deepEqual([both[0].status, both[1].status], [200, 200]);
  const got = await call(pool, "GET", `/v1/proposals/${proposal.id}`);
  assert.equal(got.json.proposal.status, "executed");
  assert.equal(
    got.json.proposal.history.filter((h: Loose) => h.event === "settle-chunk").length,
    1,
  );
});

test("a forged approval is refused before the chain is read, so garbage costs no network calls", async () => {
  const { world, pool } = setup();
  const { proposal, draft } = world.smartDraft();
  const [a, b] = world.keys;
  assert.ok(a && b);
  await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  world.chain.failReads = true;
  const forged = world.smartSession(proposal, b) as Loose;
  forged.approvals[0].approval.signature = "00".repeat(64);
  const bad = await call(pool, "POST", `/v1/proposals/${proposal.id}/approvals`, {
    session: forged,
  });
  assert.equal(bad.status, 422);
  assert.equal(bad.json.error.code, "invalid_approval");
  const good = await call(pool, "POST", `/v1/proposals/${proposal.id}/approvals`, {
    session: world.smartSession(proposal, b),
  });
  assert.equal(good.status, 503, "a genuine approval needs the chain to check membership");
});
