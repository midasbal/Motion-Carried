import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { request } from "node:http";
import { connect } from "node:net";
import { test } from "node:test";
import {
  actionChallenge,
  actionProofFromAssertion,
  approvalFromAssertion,
  externalSigner,
  type SmartProposal,
  signerId,
  TESTNET_CONTRACTS,
  verifySmartProposal,
  webAuthnKeyData,
} from "@motion-carried/core";
import { type Loose, T0 } from "./fixtures.js";
import { createPool } from "./handlers.js";
import { listen } from "./http.js";
import { RateLimiter } from "./limits.js";
import { call, setup, signed } from "./testkit.js";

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
    ...signed("cancel", id, world.outsider),
  });
  assert.equal(stranger.status, 403);
  const wrongKind = await call(pool, "POST", path, { ...signed("withdraw", id, a) });
  assert.equal(wrongKind.status, 401, "a withdraw signature is not a cancel signature");
  const bySigner = await call(pool, "POST", path, {
    ...signed("cancel", id, c),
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
  assert.equal((await call(pool, "POST", path, { ...signed("cancel", id, a) })).status, 409);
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
    ...signed("withdraw", id, c),
  });
  assert.equal(forged.status, 403, "c cannot withdraw b's approval");
  const ok = await call(pool, "POST", path, { signer: bId, ...signed("withdraw", id, b) });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.proposal.approvals.length, 1);
  assert.equal(ok.json.proposal.status, "collecting", "no longer enough approvals");
  const again = await call(pool, "POST", path, {
    signer: bId,
    ...signed("withdraw", id, b),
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

test("cross-origin: reads are open, writes are answered for the allowed origins only, and the list is configurable", async () => {
  const { world, store } = setup();
  const pool = createPool({ store, chain: world.chain, allowedOrigins: ["https://app.example"] });
  const pre = (origin: string, method: string) =>
    pool.handle(
      new Request("http://pool.test/v1/proposals", {
        method: "OPTIONS",
        headers: { origin, "access-control-request-method": method },
      }),
    );
  const web = await pre("https://motion-carried.vercel.app", "POST");
  assert.equal(web.headers.get("access-control-allow-origin"), null, "not in this pool's list");
  const mine = await pre("https://app.example", "POST");
  assert.equal(mine.status, 204);
  assert.equal(mine.headers.get("access-control-allow-origin"), "https://app.example");
  assert.equal(mine.headers.get("vary"), "origin");
  const anyRead = await pre("https://anywhere.example", "GET");
  assert.equal(anyRead.headers.get("access-control-allow-origin"), "*");
  const read = await pool.handle(
    new Request("http://pool.test/v1/health", { headers: { origin: "https://anywhere.example" } }),
  );
  assert.equal(read.headers.get("access-control-allow-origin"), "*");
  assert.match(read.headers.get("access-control-expose-headers") ?? "", /etag/);
  const defaults = createPool({ store, chain: world.chain });
  const d = await defaults.handle(
    new Request("http://pool.test/v1/proposals", {
      method: "OPTIONS",
      headers: {
        origin: "https://motion-carried.vercel.app",
        "access-control-request-method": "POST",
      },
    }),
  );
  assert.equal(d.headers.get("access-control-allow-origin"), "https://motion-carried.vercel.app");
  const local = await defaults.handle(
    new Request("http://pool.test/v1/proposals", {
      method: "OPTIONS",
      headers: { origin: "http://localhost:5173", "access-control-request-method": "POST" },
    }),
  );
  assert.equal(local.headers.get("access-control-allow-origin"), "http://localhost:5173");
});

test("a configured edge header names the client, a forged copy on the left of the list does not, and health says what the pool sees", async () => {
  const { world, store } = setup();
  const pool = createPool({
    store,
    chain: world.chain,
    clientIpHeader: "X-Real-IP",
    debugHeaders: true,
  });
  const res = await pool.handle(
    new Request("http://pool.test/v1/health", {
      headers: { "x-real-ip": "198.51.100.4", "x-forwarded-for": "6.6.6.6, 198.51.100.4" },
    }),
    { ip: "10.1.1.1" },
  );
  const json = (await res.json()) as Loose;
  assert.equal(json.client, "198.51.100.4");
  assert.equal(json.forwarded["x-forwarded-for"], "6.6.6.6, 198.51.100.4");
  const bare = await createPool({ store, chain: world.chain }).handle(
    new Request("http://pool.test/v1/health", { headers: { "x-real-ip": "198.51.100.4" } }),
    { ip: "10.1.1.1" },
  );
  const b = (await bare.json()) as Loose;
  assert.equal(b.client, "10.1.1.1", "the header is ignored unless it is configured");
  assert.equal(b.forwarded, undefined);
});

// ---------------------------------------------------------------- passkey signers

function makePasskey() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const publicKey65 = new Uint8Array(
    Buffer.concat([
      Buffer.from([4]),
      Buffer.from(jwk.x as string, "base64url"),
      Buffer.from(jwk.y as string, "base64url"),
    ]),
  );
  const credentialId = new Uint8Array(randomBytes(32));
  const answer = (challenge: Uint8Array) => {
    const clientDataJson = Buffer.from(
      JSON.stringify({
        type: "webauthn.get",
        challenge: Buffer.from(challenge).toString("base64url"),
        origin: "https://motion-carried.vercel.app",
      }),
    );
    const authenticatorData = Buffer.concat([
      createHash("sha256").update("motion-carried.vercel.app").digest(),
      Buffer.from([0x1d]),
      Buffer.from([0, 0, 0, 3]),
    ]);
    const msg = Buffer.concat([
      authenticatorData,
      createHash("sha256").update(clientDataJson).digest(),
    ]);
    return {
      signature: new Uint8Array(
        sign("sha256", msg, { key: privateKey, dsaEncoding: "ieee-p1363" }),
      ),
      authenticatorData: new Uint8Array(authenticatorData),
      clientDataJson: new Uint8Array(clientDataJson),
    };
  };
  return { publicKey65, credentialId, answer };
}

test("a passkey signer can withdraw their approval and cancel with a WebAuthn assertion over the same message", async () => {
  const { world, pool } = setup();
  const passkey = makePasskey();
  const verifier = TESTNET_CONTRACTS.webauthnVerifier;
  const rule = world.chain.smart.rules[0];
  assert.ok(rule);
  const ref = externalSigner(verifier, webAuthnKeyData(passkey.publicKey65, passkey.credentialId));
  world.chain.smart = {
    ...world.chain.smart,
    rules: [
      { ...rule, signers: [...rule.signers, ref], signerIds: [...(rule.signerIds ?? []), 99] },
    ],
  };
  const [a, b] = world.keys;
  assert.ok(a && b);
  const { proposal, draft } = world.smartDraft();
  await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  const passkeyId = signerId(ref);
  const session = {
    signer: passkeyId,
    approvals: await Promise.all(
      proposal.chunks.map(async (c) => ({
        scheme: "smart" as const,
        approval: await approvalFromAssertion(
          c.signable as SmartProposal,
          [{ publicKey65: passkey.publicKey65, credentialId: passkey.credentialId }],
          verifier,
          {
            credentialId: passkey.credentialId,
            ...passkey.answer(verifySmartProposal(c.signable as SmartProposal).digest),
          },
          { rpId: "motion-carried.vercel.app", origin: "https://motion-carried.vercel.app" },
        ),
      })),
    ),
  };
  const posted = await call(pool, "POST", `/v1/proposals/${proposal.id}/approvals`, { session });
  assert.equal(posted.status, 200, JSON.stringify(posted.json));
  const id = { id: proposal.id, network: "testnet" as const, treasury: proposal.treasury, at: T0 };
  const proofFor = (kind: "cancel" | "withdraw", p = passkey) =>
    actionProofFromAssertion(
      kind,
      id,
      { publicKey65: p.publicKey65, credentialId: p.credentialId },
      verifier,
      p.answer(actionChallenge(kind, id)),
    );

  // Someone else's passkey cannot withdraw this approval, a cancel proof is not a withdraw proof.
  const other = makePasskey();
  const stranger = await call(pool, "POST", `/v1/proposals/${proposal.id}/withdraw`, {
    signer: passkeyId,
    at: T0,
    proof: await proofFor("withdraw", other),
  });
  assert.equal(stranger.status, 403);
  const wrong = await call(pool, "POST", `/v1/proposals/${proposal.id}/withdraw`, {
    signer: passkeyId,
    at: T0,
    proof: await proofFor("cancel"),
  });
  assert.equal(wrong.status, 401);
  const unknownVerifier = await call(pool, "POST", `/v1/proposals/${proposal.id}/withdraw`, {
    signer: passkeyId,
    at: T0,
    proof: { ...(await proofFor("withdraw")), verifier: world.verifier },
  });
  assert.equal(unknownVerifier.status, 401);

  const out = await call(pool, "POST", `/v1/proposals/${proposal.id}/withdraw`, {
    signer: passkeyId,
    at: T0,
    proof: await proofFor("withdraw"),
  });
  assert.equal(out.status, 200, JSON.stringify(out.json));
  assert.equal(out.json.proposal.approvals.length, 0);

  // A passkey of a signer cancels; a passkey that is not a signer cannot.
  const noMember = await call(pool, "POST", `/v1/proposals/${proposal.id}/cancel`, {
    at: T0,
    proof: await proofFor("cancel", other),
  });
  assert.equal(noMember.status, 403);
  const cancelled = await call(pool, "POST", `/v1/proposals/${proposal.id}/cancel`, {
    at: T0,
    proof: await proofFor("cancel"),
    reason: "lost the device",
  });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.json));
  assert.equal(cancelled.json.proposal.status, "invalidated");
  assert.match(
    cancelled.json.proposal.history.at(-1).note,
    /Cancelled by passkey [0-9a-f]{8}: lost/,
  );
});

test("a body sent with DELETE reaches the handler over a real connection", async () => {
  const { world, store } = setup();
  const pool = createPool({ store, chain: world.chain });
  const { server, url } = await listen(pool, { port: 0 });
  const port = Number(new URL(url).port);
  try {
    const body = JSON.stringify({ at: 1, proof: {} });
    const answer = await raw(
      port,
      `DELETE /v1/treasuries/${"C".padEnd(56, "A")}/webhooks/${"a".repeat(32)} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
    );
    assert.match(answer, /^HTTP\/1\.1 4\d\d/);
    assert.doesNotMatch(answer, /not valid JSON/, "the body was read, not dropped");
  } finally {
    server.close();
  }
});

test("a write needs a JSON content type, and one from an unlisted browser origin is refused", async () => {
  const { world, pool } = setup();
  const a = world.keys[0];
  assert.ok(a);
  const d = world.smartDraft();
  const body = JSON.stringify({ draft: d.draft, proof: world.proof(d.proposal, a) });
  // The review's trigger: a "simple" cross-site form post, which a browser sends with no preflight.
  const simple = await pool.handle(
    new Request("http://pool.test/v1/proposals", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body,
    }),
    { ip: "10.0.0.1" },
  );
  assert.equal(simple.status, 400);
  const foreign = await pool.handle(
    new Request("http://pool.test/v1/proposals", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body,
    }),
    { ip: "10.0.0.1" },
  );
  assert.equal(foreign.status, 400);
  assert.equal((await call(pool, "POST", "/v1/proposals", JSON.parse(body))).status, 201);
});

test("creation has a pool-wide hourly ceiling and a ceiling on stored proposals, charged only after a signer is shown", async () => {
  const { world, pool } = setup({
    createsPerTreasuryPerHour: 100,
    createsPerCreatorPerHour: 100,
    createsPerIpPerHour: 100,
    createsGlobalPerHour: 2,
    maxProposals: 100,
  });
  const a = world.keys[0];
  assert.ok(a);
  const make = (i: number) => {
    const d = world.smartDraft(T0 + i);
    return call(pool, "POST", "/v1/proposals", {
      draft: d.draft,
      proof: world.proof(d.proposal, a),
    });
  };
  assert.equal((await make(0)).status, 201);
  assert.equal((await make(1)).status, 201);
  assert.equal((await make(2)).status, 429, "the third creation in the hour is refused");
  const { world: w2, pool: p2 } = setup({ maxProposals: 1 });
  const b = w2.keys[0];
  assert.ok(b);
  const first = w2.smartDraft(T0);
  assert.equal(
    (
      await call(p2, "POST", "/v1/proposals", {
        draft: first.draft,
        proof: w2.proof(first.proposal, b),
      })
    ).status,
    201,
  );
  const second = w2.smartDraft(T0 + 1);
  assert.equal(
    (
      await call(p2, "POST", "/v1/proposals", {
        draft: second.draft,
        proof: w2.proof(second.proposal, b),
      })
    ).status,
    429,
    "a full store takes no more",
  );
});
