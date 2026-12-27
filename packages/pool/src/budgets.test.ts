import assert from "node:assert/strict";
import { test } from "node:test";
import { ContractReadError, signDelegated, type TreasuryState } from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import { stateCache } from "./chain.js";
import { LanedBudget } from "./limits.js";
import { strangerKey } from "./respond.js";
import { SqliteStore } from "./sqlite.js";
import { booksPool, idOf } from "./test-support/books-pool.js";
import { T0 } from "./test-support/fixtures.js";
import { call, setup, signed } from "./test-support/testkit.js";

const BIG = {
  writesPerIpPerMinute: 10_000,
  strangerProofsPerIpPerMinute: 10_000,
  expensiveReadsPerIpPerMinute: 10_000,
};

test("a treasury reading the pool already holds spends nothing of the shared budget of chain reads", async () => {
  const { world, pool } = setup({ ...BIG, writeChainReadsPerMinute: 4 });
  const [a] = world.keys as [Keypair];
  const { proposal, draft } = world.smartDraft();
  assert.equal(
    (await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) })).status,
    201,
  );
  // From here the chain answers from what it holds: no read of the network, so no spend.
  world.chain.cached = () => true;
  const id = { id: proposal.id, network: "testnet" as const, treasury: proposal.treasury };
  const cancel = `/v1/proposals/${proposal.id}/cancel`;
  for (let i = 0; i < 12; i++) {
    const r = await call(pool, "POST", cancel, signed("cancel", id, Keypair.random()));
    assert.equal(
      r.json.error.code,
      "not_a_signer",
      `request ${i + 1} was not refused for the budget`,
    );
  }
});

test("strangers who use up the shared lane of the chain read budget cannot lock out a treasury the pool keeps", async () => {
  const { world, pool, store } = setup({ ...BIG, writeChainReadsPerMinute: 8 });
  const [a] = world.keys as [Keypair];
  const { proposal, draft } = world.smartDraft();
  assert.equal(
    (await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) })).status,
    201,
  );
  const id = { id: proposal.id, network: "testnet" as const, treasury: proposal.treasury };
  const cancel = `/v1/proposals/${proposal.id}/cancel`;
  let refused = 0;
  for (let i = 0; i < 12; i++) {
    const r = await call(pool, "POST", cancel, signed("cancel", id, Keypair.random()));
    if (r.status === 429) refused += 1;
  }
  assert.ok(refused > 0, "the shared lane ran out");
  // The treasury is not known yet: its own signer is refused with the strangers.
  const [, b] = world.keys as [Keypair, Keypair];
  const early = await call(pool, "POST", cancel, signed("cancel", id, b));
  assert.equal(early.status, 429, "a treasury the pool has no reason to keep shares the one lane");
  // Once the pool keeps it (it paid something), the reserved lane is open to it.
  store.countPaid = async () => 1;
  const late = await call(pool, "POST", cancel, signed("cancel", id, b));
  assert.equal(late.status, 200, JSON.stringify(late.json));
});

test("a laned budget keeps its reserved share for known treasuries and nothing else", () => {
  let t = 0;
  const b = new LanedBudget(8, 60, () => t, 0.25);
  for (let i = 0; i < 6; i++) assert.ok(b.hit(false).ok, "strangers spend the shared lane");
  assert.equal(b.hit(false).ok, false, "and no more");
  assert.ok(b.hit(true).ok);
  assert.ok(b.hit(true).ok);
  assert.equal(b.hit(true).ok, false, "the reserved lane is also finite");
  t += 61;
  assert.ok(b.hit(false).ok, "the minute gives it all back");
  const small = new LanedBudget(2, 60, () => t, 0.25);
  assert.ok(small.hit(false).ok);
  assert.ok(small.hit(false).ok, "a budget too small to split is one budget for all");
});

test("the stranger brake counts an IPv6 client by its whole /48", async () => {
  assert.equal(strangerKey("2001:db8:1:7::/64"), "2001:db8:1::/48");
  assert.equal(strangerKey("2001:db8:1:ffff::/64"), "2001:db8:1::/48");
  assert.equal(strangerKey("203.0.113.9"), "203.0.113.9");
  const { world, pool } = setup({ strangerProofsPerIpPerMinute: 3, writesPerIpPerMinute: 10_000 });
  const [a] = world.keys as [Keypair];
  const { proposal, draft } = world.smartDraft();
  await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  const id = { id: proposal.id, network: "testnet" as const, treasury: proposal.treasury };
  const send = (ip: string) =>
    pool.handle(
      new Request(`http://pool.test/v1/proposals/${proposal.id}/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(signed("cancel", id, Keypair.random())),
      }),
      { ip },
    );
  // Three different /64 ranges of one /48: the brake counts them as one client.
  await send("2001:db8:1:1::5");
  await send("2001:db8:1:2::5");
  await send("2001:db8:1:3::5");
  const stopped = await send("2001:db8:1:4::5");
  assert.equal(stopped.status, 429, "a fourth range of the same /48 is stopped");
  const elsewhere = await send("2001:db8:2:1::5");
  assert.notEqual(elsewhere.status, 429, "another /48 is a different client");
});

test("new execution hints from everyone together have one budget, spent only on a hash not asked about yet", async () => {
  const { world, pool } = setup({
    ...BIG,
    hintsGlobalPerMinute: 3,
    hintsPerIpPerMinute: 1000,
    hintsPerProposalPerHour: 1000,
  });
  const [a] = world.keys as [Keypair];
  const { proposal, draft } = world.smartDraft();
  await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  const hint = (n: number) =>
    call(pool, "POST", `/v1/proposals/${proposal.id}/executions`, {
      chunk: 0,
      txHash: n.toString(16).padStart(64, "0"),
    });
  for (let n = 1; n <= 3; n++) assert.equal((await hint(n)).status, 202, `hint ${n}`);
  assert.equal((await hint(1)).status, 202, "a hash asked about already costs nothing");
  const over = await hint(4);
  assert.equal(over.status, 429, JSON.stringify(over.json));
  assert.equal(over.json.error.code, "rate_limited");
});

test("new registrations from everyone together have one budget", async () => {
  const { pool } = booksPool({ registrationsGlobalPerHour: 2, registrationsPerIpPerHour: 100 });
  const a = await call(pool, "POST", "/v1/treasuries", { treasury: idOf("A") });
  const b = await call(pool, "POST", "/v1/treasuries", { treasury: idOf("B") });
  assert.ok(a.status < 300 && b.status < 300, JSON.stringify([a.json, b.json]));
  const c = await call(pool, "POST", "/v1/treasuries", { treasury: idOf("C2") });
  assert.equal(c.status, 429, JSON.stringify(c.json));
  // Asking again about a book the pool already keeps is not a new registration.
  const again = await call(pool, "POST", "/v1/treasuries", { treasury: idOf("A") });
  assert.notEqual(again.status, 429, JSON.stringify(again.json));
});

test("a contract that is not a smart account is answered with a 404 and the miss is kept for a minute", async () => {
  const { world, pool } = setup({ ...BIG });
  const [a] = world.keys as [Keypair];
  const { proposal, draft } = world.smartDraft();
  world.chain.state = async () => {
    throw new ContractReadError("get_context_rules_count", proposal.treasury, {
      kind: "host",
      name: "Value, InvalidInput",
      message: "The network refused the call",
    });
  };
  const r = await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  assert.equal(r.status, 404, JSON.stringify(r.json));
  assert.equal(r.json.error.code, "not_found");
  assert.match(r.json.error.message, /does not answer as a smart account/);

  // The chain's own cache: the refusal is held for 60 seconds, a network failure is not held at all.
  let now = 0;
  let reads = 0;
  const miss = new ContractReadError("get_context_rules_count", "C", {
    kind: "host",
    name: "Value, InvalidInput",
    message: "refused",
  });
  const cache = stateCache(
    async () => {
      reads += 1;
      throw miss;
    },
    { ttlMs: 5000, clock: () => now },
  );
  await assert.rejects(cache.state("smart", "C"), ContractReadError);
  await Promise.resolve();
  now += 30_000;
  assert.equal(cache.cached("smart", "C"), true, "still held after the usual 5 seconds");
  await assert.rejects(cache.state("smart", "C"), ContractReadError);
  assert.equal(reads, 1, "the second ask cost no read");
  now += 31_000;
  assert.equal(cache.cached("smart", "C"), false, "forgotten after a minute");
  const network = stateCache(
    async () => {
      reads += 1;
      throw new TypeError("fetch failed");
    },
    { ttlMs: 5000, clock: () => now },
  );
  await assert.rejects(network.state("smart", "C"), TypeError);
  await Promise.resolve();
  assert.equal(network.cached("smart", "C"), false, "a failed read is forgotten at once");
  const other = stateCache(
    async () => {
      throw new ContractReadError("get_context_rule", "C", {
        kind: "host",
        name: "Budget, ExceededLimit",
        message: "ran out of budget",
      });
    },
    { ttlMs: 5000, clock: () => now },
  );
  await assert.rejects(other.state("smart", "C"), ContractReadError);
  await Promise.resolve();
  assert.equal(
    other.cached("smart", "C"),
    false,
    "a call that ran out of budget is not a verdict on the address",
  );
  const good = stateCache(async () => ({}) as TreasuryState, { ttlMs: 5000, clock: () => now });
  await good.state("smart", "C");
  assert.equal(good.cached("smart", "C"), true);
  now += 6000;
  assert.equal(good.cached("smart", "C"), false);
});

test("a wallet signer whose key can no longer sign cannot withdraw its approval either", async () => {
  const { world, pool, store, clock } = setup({ ...BIG });
  const [a] = world.keys as [Keypair];
  const wallet = Keypair.random();
  const rule = world.chain.smart.rules[0];
  assert.ok(rule);
  (rule.signers as unknown[]).push({ kind: "delegated", address: wallet.publicKey() });
  const { proposal, draft } = world.smartDraft();
  await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  const first = await call(pool, "POST", `/v1/proposals/${proposal.id}/approvals`, {
    session: world.smartSession(proposal, world.keys[1] as Keypair),
  });
  assert.equal(first.status, 200, JSON.stringify(first.json));
  // That approval is stored under the wallet's name, as a wallet's own approval would be.
  const stored = await store.get(proposal.id);
  assert.ok(stored);
  const asWallet = {
    ...stored.proposal,
    approvals: stored.proposal.approvals.map((x) =>
      x.signer === world.signerIdOf(world.keys[1] as Keypair)
        ? { ...x, signer: `delegated:${wallet.publicKey()}` }
        : x,
    ),
  };
  await store.put({ ...stored, proposal: asWallet as typeof stored.proposal }, stored.version);
  world.chain.droppedMasterKeys.add(wallet.publicKey());
  const id = { id: proposal.id, network: "testnet" as const, treasury: proposal.treasury };
  const refused = await call(pool, "POST", `/v1/proposals/${proposal.id}/withdraw`, {
    ...signed("withdraw", id, wallet, clock.t),
    signer: `delegated:${wallet.publicKey()}`,
  });
  assert.equal(refused.status, 403, JSON.stringify(refused.json));
  assert.equal(refused.json.error.code, "not_a_signer");
  assert.match(refused.json.error.message, /can no longer sign for its own account/);
});

test("HEAD on the health route answers like GET with no body, and on no other route", async () => {
  const { pool } = setup();
  const get = await pool.handle(new Request("http://pool.test/v1/health"), { ip: "10.0.0.1" });
  const head = await pool.handle(new Request("http://pool.test/v1/health", { method: "HEAD" }), {
    ip: "10.0.0.1",
  });
  assert.equal(head.status, get.status);
  assert.equal(await head.text(), "");
  assert.ok((await get.text()).length > 0);
  const other = await pool.handle(
    new Request(`http://pool.test/v1/proposals/${"0".repeat(64)}`, { method: "HEAD" }),
    { ip: "10.0.0.1" },
  );
  assert.equal(other.status, 404);
});

test("a schema migration that was refused once is tried again on the next call, not remembered for the life of the process", async () => {
  const store = new SqliteStore(":memory:");
  const db = (store as unknown as { db: { exec: (sql: string) => void } }).db;
  const exec = db.exec.bind(db);
  let refuse = true;
  db.exec = (sql: string) => {
    if (refuse && sql.startsWith("begin immediate")) {
      refuse = false;
      throw new Error("database is locked");
    }
    return exec(sql);
  };
  await assert.rejects(store.get("0".repeat(32)), /database is locked/);
  assert.equal(await store.get("0".repeat(32)), undefined, "the second call migrates and answers");
});

test("a wallet signer whose key can no longer sign cannot approve a proposal", async () => {
  const { world, pool } = setup({ ...BIG });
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
  const session = async () => ({
    signer: `delegated:${wallet.publicKey()}`,
    approvals: [
      { scheme: "smart" as const, approval: await signDelegated(world.smartChunk, wallet) },
    ],
  });
  const ok = await call(pool, "POST", `/v1/proposals/${first.proposal.id}/approvals`, {
    session: await session(),
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  world.chain.droppedMasterKeys.add(wallet.publicKey());
  const refused = await call(pool, "POST", `/v1/proposals/${second.proposal.id}/approvals`, {
    session: await session(),
  });
  assert.equal(refused.status, 403, JSON.stringify(refused.json));
  assert.equal(refused.json.error.code, "not_a_signer");
  assert.match(refused.json.error.message, /can no longer sign for its own account/);
});
