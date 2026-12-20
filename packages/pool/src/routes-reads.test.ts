import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import {
  AccountNotFound,
  ArchivedEntryError,
  type JsonGet,
  replayHorizon,
} from "@motion-carried/core";
import { BodyCache } from "./body-cache.js";
import { booksPool, idOf, rec } from "./test-support/books-pool.js";
import { T0 } from "./test-support/fixtures.js";
import { call, setup } from "./test-support/testkit.js";

// ---------------------------------------------------------------- what a failed network read is called

test("a treasury that does not exist, one whose entries are archived, a down network and a fault of the pool are four different answers", async (t: TestContext) => {
  t.mock.method(console, "error", () => {});
  const { world, pool } = setup();
  const a = world.keys[0];
  assert.ok(a);
  const { proposal, draft } = world.smartDraft();
  const send = () =>
    call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });

  world.chain.state = async () => {
    throw new AccountNotFound(proposal.treasury, "smart");
  };
  const missing = await send();
  assert.equal(missing.status, 404, JSON.stringify(missing.json));
  assert.equal(missing.json.error.code, "not_found");
  assert.match(missing.json.error.message, /No contract exists at this address/);

  world.chain.state = async () => {
    throw new ArchivedEntryError([], "12345", { target: proposal.treasury });
  };
  const archived = await send();
  assert.equal(archived.status, 409, JSON.stringify(archived.json));
  assert.equal(archived.json.error.code, "wrong_state");
  assert.match(archived.json.error.message, /carried restore /);

  world.chain.state = async () => {
    throw new TypeError("fetch failed");
  };
  const down = await send();
  assert.equal(down.status, 503);
  assert.equal(down.json.error.code, "chain_unavailable");

  world.chain.state = async () => {
    throw new RangeError("a bug in the pool");
  };
  const fault = await send();
  assert.equal(fault.status, 500);
  assert.equal(fault.json.error.code, "internal");
  assert.doesNotMatch(
    fault.json.error.message,
    /bug in the pool/,
    "the cause stays in the operator's log",
  );
});

test("a proposal whose treasury cannot be read now is served as stored, not as an error", async () => {
  const { world, pool, clock } = setup({ refreshSeconds: 0 });
  const a = world.keys[0];
  assert.ok(a);
  const { proposal, draft } = world.smartDraft();
  await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  clock.t += 5;
  for (const error of [
    new AccountNotFound(proposal.treasury, "smart"),
    new ArchivedEntryError([], "1", { target: proposal.treasury }),
  ]) {
    world.chain.state = async () => {
      throw error;
    };
    const read = await call(pool, "GET", `/v1/proposals/${proposal.id}`);
    assert.equal(read.status, 200, JSON.stringify(read.json));
    assert.equal(read.json.proposal.status, "collecting");
  }
});

// ---------------------------------------------------------------- budgets for reads that cost the pool a chain read

test("a read that would look the proposal up on the chain spends a small budget, and an address that spent it is given the stored answer", async () => {
  const { world, pool, clock } = setup({ refreshSeconds: 0, expensiveReadsPerIpPerMinute: 2 });
  const a = world.keys[0];
  assert.ok(a);
  const { proposal, draft } = world.smartDraft();
  await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  clock.t += 1;
  let reads = 0;
  const state = world.chain.state.bind(world.chain);
  world.chain.state = async (kind, treasury) => {
    reads += 1;
    return state(kind, treasury);
  };
  for (let i = 0; i < 6; i++) {
    const r = await call(pool, "GET", `/v1/proposals/${proposal.id}`);
    assert.equal(r.status, 200, "a spent budget is never an error for a proposal read");
  }
  assert.ok(reads <= 2, `the chain was read ${reads} times for six reads`);
  // The budget comes back with the minute.
  clock.t += 61;
  await call(pool, "GET", `/v1/proposals/${proposal.id}`);
  assert.ok(reads >= 3);
});

test("looking a transaction up spends the same small budget, and says when it is spent", async () => {
  const { pool } = setup({ expensiveReadsPerIpPerMinute: 2 });
  const hash = "ab".repeat(32);
  assert.equal((await call(pool, "GET", `/v1/transactions/${hash}`)).status, 200);
  assert.equal((await call(pool, "GET", `/v1/transactions/${hash}`)).status, 200);
  const third = await call(pool, "GET", `/v1/transactions/${hash}`);
  assert.equal(third.status, 429);
  assert.match(third.json.error.message, /transaction lookups/);
  assert.ok(Number(third.headers.get("retry-after")) > 0);
});

test("a statement that cannot be built now is served from the last one, with its age, for up to an hour", async () => {
  const { pool, clock, books } = booksPool({ statementCacheSeconds: 10 });
  const id = idOf("B");
  await call(pool, "POST", "/v1/treasuries", { treasury: id });
  clock.t += 100;
  await pool.index();
  const first = await call(pool, "GET", `/v1/treasuries/${id}/statement`);
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("age"), null);

  const horizon = books.env.horizon;
  (books.env as { horizon: unknown }).horizon = new Proxy(horizon, {
    get() {
      throw new TypeError("fetch failed");
    },
  });
  clock.t += 30;
  const stale = await call(pool, "GET", `/v1/treasuries/${id}/statement`);
  assert.equal(stale.status, 200, JSON.stringify(stale.json));
  assert.equal(stale.headers.get("age"), "30");
  assert.deepEqual(stale.json, first.json, "the old statement, as it was");

  clock.t += 4000;
  const gone = await call(pool, "GET", `/v1/treasuries/${id}/statement`);
  assert.equal(gone.status, 503, "past an hour it is better to say so than to serve it");
});

test("building statements is budgeted per address and for the whole pool, and the stored one is served when the budget is spent", async () => {
  const { pool, clock } = booksPool({ statementCacheSeconds: 1, expensiveReadsPerIpPerMinute: 1 });
  const id = idOf("B");
  await call(pool, "POST", "/v1/treasuries", { treasury: id });
  clock.t += 100;
  await pool.index();
  const built = await call(pool, "GET", `/v1/treasuries/${id}/statement`);
  assert.equal(built.status, 200);
  clock.t += 5;
  const second = await call(pool, "GET", `/v1/treasuries/${id}/statement`);
  assert.equal(second.status, 200);
  assert.equal(
    second.headers.get("age"),
    "5",
    "the budget was spent, so the earlier statement is served",
  );
});

test("many requests for one statement at the same moment share one build, and cost one share of the budget", async () => {
  const id = idOf("B");
  const inner = replayHorizon(rec);
  let reads = 0;
  const slow: JsonGet = {
    url: inner.url,
    async get<T>(path: string): Promise<T> {
      if (path.split("?")[0] === `/accounts/${id}`) {
        reads += 1;
        await new Promise((r) => setTimeout(r, 40));
      }
      return inner.get<T>(path);
    },
  };
  const { pool, clock } = booksPool(
    { statementCacheSeconds: 1, expensiveReadsPerIpPerMinute: 1 },
    undefined,
    undefined,
    slow,
  );
  await call(pool, "POST", "/v1/treasuries", { treasury: id });
  clock.t += 100;
  await pool.index();
  reads = 0;
  const answers = await Promise.all(
    Array.from({ length: 8 }, () => call(pool, "GET", `/v1/treasuries/${id}/statement`)),
  );
  assert.deepEqual(
    answers.map((a) => a.status),
    Array(8).fill(200),
    "with a budget of one build, every request still got the statement",
  );
  assert.equal(reads, 1, "the chain's balance was read once");
  assert.equal(new Set(answers.map((a) => JSON.stringify(a.json))).size, 1);
});

test("the statement cache is bounded by bytes: the oldest go first, and one body bigger than the whole is not kept", () => {
  const cache = new BodyCache(100, 10);
  cache.set("a", "x".repeat(40), 1);
  cache.set("b", "x".repeat(40), 2);
  cache.set("c", "x".repeat(40), 3);
  assert.equal(cache.get("a"), undefined, "the oldest was dropped to stay within 100 bytes");
  assert.ok(cache.get("b") && cache.get("c"));
  assert.ok(cache.bytes <= 100);
  cache.set("big", "x".repeat(101), 4);
  assert.equal(cache.get("big"), undefined);
  assert.equal(cache.size, 2, "an oversized body takes nothing else with it");
  cache.set("b", "y", 5);
  assert.equal(cache.bytes, 41, "replacing a key frees what it held");
  const few = new BodyCache(1000, 2);
  for (const [i, k] of ["p", "q", "r"].entries()) few.set(k, "z", i);
  assert.equal(few.size, 2);
});

// ---------------------------------------------------------------- stored proposals per treasury

test("a treasury cannot fill the pool with stored proposals: past its share a new one is refused until ended ones are cleared", async () => {
  const { world, pool } = setup({
    storedPerTreasury: 2,
    createsPerTreasuryPerHour: 50,
    createsPerCreatorPerHour: 50,
  });
  const a = world.keys[0];
  assert.ok(a);
  for (let i = 0; i < 2; i++) {
    const d = world.smartDraft(T0 + i);
    assert.equal(
      (
        await call(pool, "POST", "/v1/proposals", {
          draft: d.draft,
          proof: world.proof(d.proposal, a),
        })
      ).status,
      201,
    );
  }
  const third = world.smartDraft(T0 + 2);
  const refused = await call(pool, "POST", "/v1/proposals", {
    draft: third.draft,
    proof: world.proof(third.proposal, a),
  });
  assert.equal(refused.status, 409, JSON.stringify(refused.json));
  assert.match(refused.json.error.message, /already has 2 proposals stored/);
});

// ---------------------------------------------------------------- the lookup by transaction

test("a classic payout is found by the hash of the transaction the signers approved and by the one the chain shows after a fee bump", async () => {
  const { world, pool, store } = setup();
  const a = world.keys[0];
  assert.ok(a);
  const { proposal, draft } = world.classicDraft();
  const made = await call(pool, "POST", "/v1/proposals", {
    draft,
    proof: world.proof(proposal, a),
  });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const first = proposal.chunks[0];
  assert.ok(first);
  const inner = (first.signable as { txHash: string }).txHash;
  const outer = "ee".repeat(32);
  const stored = await store.get(proposal.id);
  assert.ok(stored);
  const chunk = stored.proposal.chunks[0];
  assert.ok(chunk);
  const sent = {
    ...stored.proposal,
    chunks: [{ ...chunk, state: "executed" as const, txHash: outer }],
    status: "executed" as const,
  };
  await store.put({ proposal: sent, proof: stored.proof, updatedAt: T0 + 5 }, stored.version);

  for (const hash of [inner, outer]) {
    const found = await call(pool, "GET", `/v1/transactions/${hash}`);
    assert.equal(found.status, 200);
    assert.deepEqual(
      found.json.items.map((i: { id: string }) => i.id),
      [proposal.id],
      `found by ${hash === inner ? "the inner" : "the outer"} hash`,
    );
    assert.equal(found.json.items[0].label, undefined, "a list never carries the label");
    assert.equal(found.json.items[0].purpose, "payout");
  }
  assert.deepEqual((await call(pool, "GET", `/v1/transactions/${"00".repeat(32)}`)).json.items, []);
  assert.equal((await call(pool, "GET", "/v1/transactions/not-a-hash")).status, 400);
});

// ---------------------------------------------------------------- health

test("health says what build is running and how close the pool is to its limits", async () => {
  const { world, pool, clock } = setup({ maxProposals: 2 });
  const a = world.keys[0];
  assert.ok(a);
  const bare = await call(pool, "GET", "/v1/health");
  assert.equal(bare.status, 200);
  assert.equal(bare.json.proposalCeiling, 2);
  assert.equal(bare.json.build, undefined, "no build is claimed when none was given");
  assert.deepEqual(bare.json.alerts, []);
  assert.ok(bare.json.retention.proposalSeconds > 0);
  assert.ok(bare.json.retention.idleBookSeconds > 0);
  for (let i = 0; i < 2; i++) {
    const d = world.smartDraft(T0 + i);
    await call(pool, "POST", "/v1/proposals", {
      draft: d.draft,
      proof: world.proof(d.proposal, a),
    });
  }
  clock.t += 31;
  const full = await call(pool, "GET", "/v1/health");
  assert.equal(full.json.proposals, 2);
  assert.equal(full.json.alerts.length, 1);
  assert.match(full.json.alerts[0], /2 of at most 2 proposals/);
});
