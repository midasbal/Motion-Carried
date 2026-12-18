import assert from "node:assert/strict";
import { request } from "node:http";
import { connect } from "node:net";
import { test } from "node:test";
import { signAction } from "@motion-carried/core";
import { type Loose, T0 } from "./fixtures.js";
import { createPool } from "./handlers.js";
import { listen } from "./http.js";
import { RateLimiter } from "./limits.js";
import { call, setup } from "./testkit.js";

test("a creation attempt by a stranger does not use up the treasury's creation budget", async () => {
  const { world, pool } = setup({ createsPerTreasuryPerHour: 1, createsPerCreatorPerHour: 5 });
  const a = world.keys[0];
  assert.ok(a);
  for (let i = 0; i < 5; i++) {
    const d = world.smartDraft(T0 + i);
    const r = await call(pool, "POST", "/v1/proposals", {
      draft: { ...d.draft, creator: world.outsider.publicKey() },
      proof: world.proof({ ...d.proposal, creator: world.outsider.publicKey() }, world.outsider),
    });
    assert.notEqual(
      r.status,
      429,
      "the stranger is refused, but never rate limited on the treasury",
    );
  }
  const d = world.smartDraft(T0 + 10);
  const real = await call(pool, "POST", "/v1/proposals", {
    draft: d.draft,
    proof: world.proof(d.proposal, a),
  });
  assert.equal(real.status, 201, "a real signer still has the treasury's whole budget");
  const d2 = world.smartDraft(T0 + 11);
  const second = await call(pool, "POST", "/v1/proposals", {
    draft: d2.draft,
    proof: world.proof(d2.proposal, a),
  });
  assert.equal(second.status, 429);
});

test("one creator has a budget of their own across treasuries", async () => {
  const { world, pool } = setup({ createsPerTreasuryPerHour: 50, createsPerCreatorPerHour: 2 });
  const a = world.keys[0];
  assert.ok(a);
  const codes: number[] = [];
  for (let i = 0; i < 3; i++) {
    const d = world.smartDraft(T0 + i);
    codes.push(
      (
        await call(pool, "POST", "/v1/proposals", {
          draft: d.draft,
          proof: world.proof(d.proposal, a),
        })
      ).status,
    );
  }
  assert.deepEqual(codes, [201, 201, 429]);
});

test("the creator or a current signer can cancel; a stranger and a bad signature cannot; approvals are not unsigned", async () => {
  const { world, pool } = setup();
  const { proposal, draft } = world.smartDraft();
  const [a, b, c] = world.keys;
  assert.ok(a && b && c);
  await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  await call(pool, "POST", `/v1/proposals/${proposal.id}/approvals`, {
    session: world.smartSession(proposal, b),
  });
  const path = `/v1/proposals/${proposal.id}/cancel`;
  const id = { id: proposal.id, network: "testnet" as const, treasury: proposal.treasury };
  const stranger = await call(pool, "POST", path, {
    proof: signAction("cancel", id, world.outsider),
  });
  assert.equal(stranger.status, 403);
  const wrongKind = await call(pool, "POST", path, { proof: signAction("withdraw", id, a) });
  assert.equal(wrongKind.status, 401, "a withdraw signature is not a cancel signature");
  const bySigner = await call(pool, "POST", path, {
    proof: signAction("cancel", id, c),
    reason: "wrong payee",
  });
  assert.equal(bySigner.status, 200);
  assert.equal(bySigner.json.proposal.status, "invalidated");
  const note = bySigner.json.proposal.history.at(-1).note as string;
  assert.match(
    note,
    /Cancelled by G\w{5}\.\.\.\w{4}: wrong payee/,
    "it is recorded who cancelled and why",
  );
  assert.equal(bySigner.json.proposal.approvals.length, 1, "the record keeps what was signed");
  assert.equal(
    (await call(pool, "POST", path, { proof: signAction("cancel", id, a) })).status,
    409,
  );
  // The chain is still the truth: a verified execution is recorded after a cancel.
  world.chain.outcomes.set("ee".repeat(32), { state: "executed", ledger: 5 });
  const after = await call(pool, "POST", `/v1/proposals/${proposal.id}/executions`, {
    chunk: 0,
    txHash: "ee".repeat(32),
  });
  assert.equal(after.json.view.proposal.status, "executed");
});

test("an approver can withdraw their own approval and nobody else's, and the proposal is rechecked", async () => {
  const { world, pool } = setup();
  const { proposal, draft } = world.smartDraft();
  const [a, b, c] = world.keys;
  assert.ok(a && b && c);
  await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  for (const k of [b, c])
    await call(pool, "POST", `/v1/proposals/${proposal.id}/approvals`, {
      session: world.smartSession(proposal, k),
    });
  const path = `/v1/proposals/${proposal.id}/withdraw`;
  const id = { id: proposal.id, network: "testnet" as const, treasury: proposal.treasury };
  const bId = world.signerIdOf(b);
  const forged = await call(pool, "POST", path, {
    signer: bId,
    proof: signAction("withdraw", id, c),
  });
  assert.equal(forged.status, 403, "c cannot withdraw b's approval");
  const ok = await call(pool, "POST", path, { signer: bId, proof: signAction("withdraw", id, b) });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.proposal.approvals.length, 1);
  assert.equal(ok.json.proposal.status, "collecting", "no longer enough approvals");
  const again = await call(pool, "POST", path, {
    signer: bId,
    proof: signAction("withdraw", id, b),
  });
  assert.equal(again.status, 404);
});

test("the client address is counted from the right of X-Forwarded-For, so a forged left entry buys nothing", async () => {
  const { world, store, clock } = setup({ writesPerIpPerMinute: 2 });
  const pool = createPool({
    store,
    chain: world.chain,
    now: () => clock.t,
    limits: { writesPerIpPerMinute: 2 },
    trustedProxyHops: 1,
  });
  const send = (forwarded: string) =>
    pool.handle(
      new Request("http://pool.test/v1/proposals", {
        method: "POST",
        headers: { "x-forwarded-for": forwarded },
        body: "{}",
      }),
      { ip: "10.9.9.9" },
    );
  const codes: number[] = [];
  for (let i = 0; i < 4; i++) codes.push((await send(`1.1.1.${i}, 203.0.113.7`)).status);
  assert.deepEqual(codes, [400, 400, 429, 429], "rotating the left entry does not reset the limit");
  assert.equal((await send("203.0.113.8")).status, 400, "another real client has its own budget");
  const untrusted = createPool({
    store,
    chain: world.chain,
    now: () => clock.t,
    limits: { writesPerIpPerMinute: 1 },
  });
  const one = () =>
    untrusted.handle(
      new Request("http://pool.test/v1/proposals", {
        method: "POST",
        headers: { "x-forwarded-for": `9.9.9.${Math.random()}` },
        body: "{}",
      }),
      { ip: "10.9.9.9" },
    );
  assert.equal((await one()).status, 400);
  assert.equal((await one()).status, 429, "without trusted hops the header is ignored");
});

test("the limiter never holds more keys than its cap", () => {
  let t = 0;
  const l = new RateLimiter(5, 3600, () => t, 50);
  for (let i = 0; i < 500; i++) {
    t += 1;
    l.hit(`k${i}`);
  }
  const size = (l as unknown as { windows: Map<string, unknown> }).windows.size;
  assert.ok(size <= 50, `holds ${size} keys`);
});

test("a network outage serves what is stored, but a fault in the pool itself is not swallowed", async () => {
  const { world, pool, store, clock } = setup({ refreshSeconds: 0 });
  const a = world.keys[0];
  assert.ok(a);
  const { proposal, draft } = world.smartDraft();
  await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  clock.t += 1;
  world.chain.failReads = true;
  assert.equal((await call(pool, "GET", `/v1/proposals/${proposal.id}`)).status, 200);
  world.chain.failReads = false;
  world.chain.ledgerNow = world.smartChunk.expiryLedger + 1;
  store.put = async () => {
    throw new TypeError("a bug in the pool");
  };
  const got = await call(pool, "GET", `/v1/proposals/${proposal.id}`);
  assert.equal(got.status, 500);
  assert.equal(got.json.error.code, "internal");
});

function raw(port: number, text: string): Promise<string> {
  return new Promise((resolve) => {
    const s = connect(port, "127.0.0.1", () => s.write(text));
    let out = "";
    s.on("data", (d) => {
      out += d.toString();
    });
    s.on("close", () => resolve(out));
    s.on("error", () => resolve(out));
    setTimeout(() => s.destroy(), 1500);
  });
}

function get(port: number, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const r = request({ host: "127.0.0.1", port, path }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    r.on("error", reject);
    r.end();
  });
}

test("a real listening server survives TRACE, a malformed Host, a broken request line and an oversized body", async () => {
  const { world, store } = setup();
  const pool = createPool({ store, chain: world.chain });
  const { server, url } = await listen(pool, { port: 0 });
  const port = Number(new URL(url).port);
  try {
    assert.equal(await get(port, "/v1/health"), 200);
    const trace = await raw(
      port,
      "TRACE /v1/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    );
    assert.match(trace, /^HTTP\/1\.1 (400|404|405)/);
    const badHost = await raw(
      port,
      "GET /v1/health HTTP/1.1\r\nHost: bad host/\\\r\nConnection: close\r\n\r\n",
    );
    assert.match(badHost, /^HTTP\/1\.1 (200|400)/);
    const garbage = await raw(port, "NOT HTTP AT ALL\r\n\r\n");
    assert.match(garbage, /400|^$/);
    assert.equal(await get(port, "/v1/health"), 200, "still serving after each of them");
    const big = "x".repeat(300 * 1024);
    const oversized = await raw(
      port,
      `POST /v1/proposals HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${big.length}\r\nConnection: close\r\n\r\n${big}`,
    );
    assert.match(oversized, /^HTTP\/1\.1 413/);
    assert.equal(await get(port, "/v1/health"), 200);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await store.close();
  }
});

test("a sweep that is already running is not started twice, and every open page is visited", async () => {
  const { world, pool } = setup({ refreshSeconds: 0 });
  const a = world.keys[0];
  assert.ok(a);
  for (let i = 0; i < 3; i++) {
    const d = world.smartDraft(T0 + i);
    await call(pool, "POST", "/v1/proposals", {
      draft: d.draft,
      proof: world.proof(d.proposal, a),
    });
  }
  const [x, y] = await Promise.all([pool.sweep(), pool.sweep()]);
  const results = [x, y] as Loose[];
  assert.equal(results.filter((r) => r.skipped).length, 1);
  assert.equal(results.find((r) => !r.skipped).checked, 3);
});
