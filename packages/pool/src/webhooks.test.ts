import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  externalSigner,
  messageChallenge,
  proofFromAssertion,
  signMessage,
  TESTNET_CONTRACTS,
  type WebhookRegistered,
  webAuthnKeyData,
  webhookMessage,
  webhookUrlDigest,
} from "@motion-carried/core";
import type { Keypair } from "@stellar/stellar-sdk";
import { signBody } from "./deliver.js";
import { createPool, type Pool, type PoolOptions } from "./handlers.js";
import { SqliteStore } from "./sqlite.js";
import type { OutgoingRequest, WebhookIo } from "./ssrf.js";
import { type Loose, makeWorld, T0, type World } from "./test-support/fixtures.js";
import { skipNotices } from "./test-support/notices.js";
import { makePasskey } from "./test-support/passkey.js";
import { call } from "./test-support/testkit.js";

class FakeIo implements WebhookIo {
  answers = new Map<string, string[]>();
  sent: OutgoingRequest[] = [];
  resolved: string[] = [];
  status = 204;
  retryAfter: number | undefined;
  async resolve(host: string): Promise<readonly string[]> {
    this.resolved.push(host);
    return this.answers.get(host) ?? ["93.184.216.34"];
  }
  async send(r: OutgoingRequest) {
    this.sent.push(r);
    return {
      status: this.status,
      ...(this.retryAfter === undefined ? {} : { retryAfter: this.retryAfter }),
    };
  }
}

function build(extra: Partial<PoolOptions> = {}) {
  const world = makeWorld();
  const store = new SqliteStore(":memory:");
  const io = new FakeIo();
  const clock = { t: T0 };
  const pool: Pool = createPool({
    store,
    chain: world.chain,
    now: () => clock.t,
    webhookIo: io,
    autoDeliver: false,
    limits: { refreshSeconds: 0 },
    ...extra,
  });
  return { world, store, io, clock, pool };
}

const URL1 = "https://hooks.example.com/services/T000/B000/secretpart";
const NET = "testnet" as const;

async function register(
  pool: Pool,
  treasury: string,
  key: Keypair,
  url: string,
  at: number,
  extra: Loose = {},
) {
  const message = webhookMessage("register", {
    network: NET,
    treasury,
    target: webhookUrlDigest(url),
    at,
  });
  return call(pool, "POST", `/v1/treasuries/${treasury}/webhooks`, {
    url,
    format: "json",
    at,
    proof: signMessage(message, key),
    ...extra,
  });
}

async function start(world: World, pool: Pool): Promise<{ treasury: string; proposalId: string }> {
  const [a] = world.keys;
  const { proposal, draft } = world.smartDraft();
  const made = await call(pool, "POST", "/v1/proposals", {
    draft,
    proof: world.proof(proposal, a as Keypair),
  });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  return { treasury: proposal.treasury, proposalId: proposal.id };
}

test("a signer registers, lists and removes a webhook; strangers, stale or reused proofs and the URL itself never get through or out", async () => {
  const { world, pool, store, clock } = build();
  const [a, b] = world.keys as [Keypair, Keypair];
  const { treasury } = world.smartDraft().proposal;
  const url = URL1;

  const stranger = await register(pool, treasury, world.outsider, url, clock.t);
  assert.equal(stranger.status, 403);
  assert.equal(stranger.json.error.code, "not_a_signer");
  const stale = await register(pool, treasury, a, url, clock.t - 3600);
  assert.equal(stale.status, 401);
  // A proof made for one URL does not register another.
  const other = webhookMessage("register", {
    network: NET,
    treasury,
    target: webhookUrlDigest(url),
    at: clock.t,
  });
  const wrongUrl = await call(pool, "POST", `/v1/treasuries/${treasury}/webhooks`, {
    url: "https://hooks.example.com/services/other",
    format: "json",
    at: clock.t,
    proof: signMessage(other, a),
  });
  assert.equal(wrongUrl.status, 401);
  // A proof of the wrong action does not work as a register proof.
  const asRemove = webhookMessage("remove", {
    network: NET,
    treasury,
    target: webhookUrlDigest(url),
    at: clock.t,
  });
  const bad = await call(pool, "POST", `/v1/treasuries/${treasury}/webhooks`, {
    url,
    format: "json",
    at: clock.t,
    proof: signMessage(asRemove, a),
  });
  assert.equal(bad.status, 401);
  for (const refused of [
    { url: "http://hooks.example.com/x" },
    { url: "https://127.0.0.1/x" },
    { url: "https://example.com:8080/x" },
  ]) {
    const r = await register(pool, treasury, a, refused.url, clock.t);
    assert.equal(r.status, 422, refused.url);
    assert.equal(r.json.error.code, "invalid_webhook");
  }
  assert.equal((await register(pool, treasury, a, url, clock.t, { format: "nope" })).status, 400);
  assert.equal((await register(pool, treasury, a, url, clock.t, { events: ["x"] })).status, 400);

  const ok = await register(pool, treasury, a, url, clock.t, { events: ["proposal.ready"] });
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  const registered = ok.json as WebhookRegistered;
  assert.match(registered.secret ?? "", /^[0-9a-f]{64}$/);
  assert.equal(registered.webhook.format, "json");
  assert.deepEqual(registered.webhook.events, ["proposal.ready"]);
  assert.equal(registered.webhook.includeLabels, false);
  assert.equal(registered.webhook.status, "active");
  assert.match(registered.webhook.fingerprint, /^hooks\.example\.com\/[0-9a-f]{10}$/);

  const list = await call(pool, "GET", `/v1/treasuries/${treasury}/webhooks`);
  assert.equal(list.status, 200);
  assert.equal(list.json.items.length, 1);
  // The URL and the secret are bearer secrets: no route returns them, in any field.
  const wire = JSON.stringify([ok.json.webhook, list.json]);
  assert.ok(!wire.includes("secretpart") && !wire.includes("/services/"));
  assert.ok(!JSON.stringify(list.json).includes(registered.secret ?? "?"));
  assert.equal(
    (await store.webhooksOf(NET, treasury))[0]?.url,
    url,
    "stored for delivery, nowhere else",
  );

  // Registering the same URL again is the same hook, with a new secret.
  const again = await register(pool, treasury, b, url, clock.t);
  assert.equal(again.status, 201);
  assert.equal(again.json.webhook.id, registered.webhook.id);
  assert.notEqual(again.json.secret, registered.secret);
  assert.equal(
    (await call(pool, "GET", `/v1/treasuries/${treasury}/webhooks`)).json.items.length,
    1,
  );

  // Removal needs its own proof, for that hook's id (a signer who never saw the URL can sign it), and a signer.
  const id = registered.webhook.id;
  const removal = (k: Keypair, at = clock.t) => ({
    at,
    proof: signMessage(webhookMessage("remove", { network: NET, treasury, target: id, at }), k),
  });
  assert.equal(
    (
      await call(
        pool,
        "DELETE",
        `/v1/treasuries/${treasury}/webhooks/${id}`,
        removal(world.outsider),
      )
    ).status,
    403,
  );
  const asRegister = signMessage(
    webhookMessage("register", {
      network: NET,
      treasury,
      target: webhookUrlDigest(url),
      at: clock.t,
    }),
    a,
  );
  assert.equal(
    (
      await call(pool, "DELETE", `/v1/treasuries/${treasury}/webhooks/${id}`, {
        at: clock.t,
        proof: asRegister,
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await call(
        pool,
        "DELETE",
        `/v1/treasuries/${treasury}/webhooks/${"0".repeat(32)}`,
        removal(a),
      )
    ).status,
    404,
  );
  const gone = await call(pool, "DELETE", `/v1/treasuries/${treasury}/webhooks/${id}`, removal(a));
  assert.equal(gone.status, 200);
  assert.equal(
    (await call(pool, "GET", `/v1/treasuries/${treasury}/webhooks`)).json.items.length,
    0,
  );
});

test("a classic treasury's signer registers with a G key", async () => {
  const { world, pool, clock } = build();
  const treasury = world.classicAccount.publicKey();
  assert.equal((await register(pool, treasury, world.outsider, URL1, clock.t)).status, 403);
  const ok = await register(pool, treasury, world.classicAccount, URL1, clock.t, {
    format: "discord",
  });
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  assert.equal(ok.json.secret, undefined, "only the json format has a signing secret");
});

test("a passkey signer registers and removes a webhook with a WebAuthn assertion over the same message", async () => {
  const { world, pool, clock } = build();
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
  const { treasury } = world.smartDraft().proposal;
  const proofFor = (
    action: "register" | "remove",
    at: number,
    p = passkey,
    target = webhookUrlDigest(URL1),
  ) =>
    proofFromAssertion(
      webhookMessage(action, { network: NET, treasury, target, at }),
      { publicKey65: p.publicKey65, credentialId: p.credentialId },
      verifier,
      p.answer(messageChallenge(webhookMessage(action, { network: NET, treasury, target, at }))),
    );

  const stranger = makePasskey();
  const refused = await call(pool, "POST", `/v1/treasuries/${treasury}/webhooks`, {
    url: URL1,
    format: "slack",
    at: clock.t,
    proof: await proofFor("register", clock.t, stranger),
  });
  assert.equal(refused.status, 403);
  const wrongAction = await call(pool, "POST", `/v1/treasuries/${treasury}/webhooks`, {
    url: URL1,
    format: "slack",
    at: clock.t,
    proof: await proofFor("remove", clock.t),
  });
  assert.equal(wrongAction.status, 401);
  const ok = await call(pool, "POST", `/v1/treasuries/${treasury}/webhooks`, {
    url: URL1,
    format: "slack",
    at: clock.t,
    proof: await proofFor("register", clock.t),
  });
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  const gone = await call(
    pool,
    "DELETE",
    `/v1/treasuries/${treasury}/webhooks/${ok.json.webhook.id}`,
    {
      at: clock.t,
      proof: await proofFor("remove", clock.t, passkey, ok.json.webhook.id),
    },
  );
  assert.equal(gone.status, 200, JSON.stringify(gone.json));
});

test("a treasury has a few webhooks at most, and a registration budget that strangers cannot spend", async () => {
  const { world, pool, clock } = build({
    limits: { webhooksPerTreasury: 2, webhookChangesPerTreasuryPerHour: 4 },
  });
  const [a] = world.keys as [Keypair];
  const { treasury } = world.smartDraft().proposal;
  for (let i = 0; i < 5; i++) {
    assert.equal(
      (await register(pool, treasury, world.outsider, `https://h${i}.example.com/x`, clock.t))
        .status,
      403,
    );
  }
  assert.equal(
    (await register(pool, treasury, a, "https://h1.example.com/x", clock.t)).status,
    201,
  );
  assert.equal(
    (await register(pool, treasury, a, "https://h2.example.com/x", clock.t)).status,
    201,
  );
  const third = await register(pool, treasury, a, "https://h3.example.com/x", clock.t);
  assert.equal(third.status, 409);
  assert.match(third.json.error.message, /already has 2 webhooks/);
  clock.t += 1; // a proof works once, so the next one is made a second later
  assert.equal(
    (await register(pool, treasury, a, "https://h2.example.com/x", clock.t)).status,
    201,
    "an existing hook can be re-registered",
  );
  const over = await register(pool, treasury, a, "https://h2.example.com/x", clock.t);
  assert.equal(over.status, 429);
});

test("json deliveries are signed, carry an event id for deduplication, and say numbers only; chat formats get their own bodies", async () => {
  const { world, pool, io, clock, store } = build();
  const [a, b, c] = world.keys as [Keypair, Keypair, Keypair];
  const { treasury } = world.smartDraft().proposal;
  const json = (await register(pool, treasury, a, URL1, clock.t)).json as WebhookRegistered;
  const discordUrl = "https://discord.com/api/webhooks/1/token";
  const slackUrl = "https://hooks.slack.com/services/T/B/x";
  await register(pool, treasury, a, discordUrl, clock.t, { format: "discord" });
  await register(pool, treasury, a, slackUrl, clock.t, {
    format: "slack",
    includeLabels: true,
    events: ["proposal.created"],
  });
  await skipNotices(store, clock.t);

  const { proposalId } = await start(world, pool);
  for (const k of [b, c]) {
    await call(pool, "POST", `/v1/proposals/${proposalId}/approvals`, {
      session: world.smartSession(world.smartDraft().proposal, k),
    });
  }
  const run = await pool.deliver();
  assert.ok(run.sent >= 5, JSON.stringify(run));

  const mine = io.sent.filter((s) => s.url.host === "hooks.example.com");
  assert.equal(mine.length, 4, "created, two approvals, ready");
  for (const s of mine) {
    const ts = Number(s.headers["x-mc-timestamp"]);
    assert.equal(s.headers["x-mc-signature"], signBody(json.secret as string, ts, s.body));
    assert.equal(
      s.headers["x-mc-signature"],
      `v1=${createHmac("sha256", json.secret as string)
        .update(`${ts}.${s.body}`)
        .digest("hex")}`,
    );
    const body = JSON.parse(s.body);
    assert.equal(body.event.id, s.headers["x-mc-event-id"]);
    assert.equal(body.event.proposal, proposalId);
    assert.ok(!s.body.includes("test payout"), "no label unless asked");
    assert.equal(s.address, "93.184.216.34", "connects to the vetted address");
  }
  assert.equal(new Set(mine.map((s) => s.headers["x-mc-event-id"])).size, 4);

  const discord = io.sent.find((s) => s.url.host === "discord.com");
  const dbody = JSON.parse(discord?.body ?? "{}");
  assert.deepEqual(dbody.allowed_mentions, { parse: [] });
  assert.match(
    dbody.content,
    /^Proposal [0-9a-f]{8} \(testnet, treasury [A-Z0-9]{6}\.\.\.[A-Z0-9]{4}\) was created: 0 of 2 approvals so far\.$/,
  );
  assert.equal(discord?.headers["x-mc-signature"], undefined, "chat formats are not signed");

  const slack = io.sent.filter((s) => s.url.host === "hooks.slack.com");
  assert.equal(slack.length, 1, "filtered to the one subscribed type");
  assert.match(JSON.parse(slack[0]?.body ?? "{}").text, /Label: test payout/);
  // Nothing is sent twice.
  const before = io.sent.length;
  await pool.deliver();
  assert.equal(io.sent.length, before);

  const listed = (await call(pool, "GET", `/v1/treasuries/${treasury}/webhooks`)).json
    .items as Loose[];
  assert.ok(listed.every((w) => w.last?.ok === true && w.last.result === "http 204"));
});

test("a failing receiver is retried with growing waits, the event is given up on, and a hook that keeps failing is disabled until a signer registers it again", async () => {
  const { world, pool, io, clock } = build();
  const [a] = world.keys as [Keypair];
  const { treasury } = world.smartDraft().proposal;
  const reg = (
    await register(pool, treasury, a, URL1, clock.t, {
      events: ["proposal.created", "proposal.cancelled"],
    })
  ).json as WebhookRegistered;
  io.status = 500;
  await start(world, pool);
  const waits = [30, 120, 600, 3600, 21600];
  for (const wait of waits) {
    const r = await pool.deliver();
    assert.equal(r.retried, 1);
    const early = await pool.deliver();
    assert.equal(early.retried + early.sent + early.gave_up, 0, "not due yet");
    clock.t += wait - 1;
    assert.equal((await pool.deliver()).retried, 0, `still ${1}s early`);
    clock.t += 1;
  }
  const last = await pool.deliver();
  assert.equal(last.gave_up, 1);
  let hook = (await call(pool, "GET", `/v1/treasuries/${treasury}/webhooks`)).json
    .items[0] as Loose;
  assert.equal(hook.status, "active");
  assert.match(hook.last.result, /http 500; gave up/);
  assert.equal(hook.last.ok, false);

  // Two more failed attempts reach eight in a row and switch the hook off.
  const second = world.smartDraft(clock.t);
  await call(pool, "POST", "/v1/proposals", {
    draft: second.draft,
    proof: world.proof(second.proposal, a),
  });
  await pool.deliver();
  clock.t += 30;
  await pool.deliver();
  hook = (await call(pool, "GET", `/v1/treasuries/${treasury}/webhooks`)).json.items[0] as Loose;
  assert.equal(hook.status, "disabled");
  assert.match(hook.reason, /kept failing/);
  const sentBefore = io.sent.length;
  clock.t += 100000;
  await pool.deliver();
  assert.equal(io.sent.length, sentBefore, "a disabled hook is left alone");

  io.status = 204;
  const back = (await register(pool, treasury, a, URL1, clock.t)).json as WebhookRegistered;
  assert.equal(back.webhook.id, reg.webhook.id);
  assert.equal(back.webhook.status, "active");
  assert.notEqual(back.secret, reg.secret);
});

test("a receiver that says the hook is gone, or redirects, is not retried; the first disables the hook", async () => {
  const { world, pool, io, clock } = build();
  const [a] = world.keys as [Keypair];
  const { treasury } = world.smartDraft().proposal;
  await register(pool, treasury, a, URL1, clock.t);
  io.status = 302;
  await start(world, pool);
  const r = await pool.deliver();
  assert.equal(r.gave_up, 1);
  let hook = (await call(pool, "GET", `/v1/treasuries/${treasury}/webhooks`)).json
    .items[0] as Loose;
  assert.match(hook.last.result, /redirects are not followed/);
  assert.equal(hook.status, "active");
  io.status = 410;
  const second = world.smartDraft(T0 + 50);
  await call(pool, "POST", "/v1/proposals", {
    draft: second.draft,
    proof: world.proof(second.proposal, a),
  });
  await pool.deliver();
  hook = (await call(pool, "GET", `/v1/treasuries/${treasury}/webhooks`)).json.items[0] as Loose;
  assert.equal(hook.status, "disabled");
  assert.match(hook.reason, /no longer exists/);
});

test("the address is checked at registration and again on every delivery, so a name that starts pointing inward is never contacted", async () => {
  const { world, pool, io, clock } = build();
  const [a] = world.keys as [Keypair];
  const { treasury } = world.smartDraft().proposal;
  io.answers.set("evil.example.com", ["10.0.0.9"]);
  const refused = await register(pool, treasury, a, "https://evil.example.com/x", clock.t);
  assert.equal(refused.status, 422);
  assert.match(refused.json.error.message, /private address/);
  io.answers.set("evil.example.com", ["8.8.8.8", "::1"]);
  assert.equal(
    (await register(pool, treasury, a, "https://evil.example.com/x", clock.t)).status,
    422,
  );
  io.answers.set("rebind.example.com", ["93.184.216.34"]);
  assert.equal(
    (await register(pool, treasury, a, "https://rebind.example.com/x", clock.t)).status,
    201,
  );
  // After registration the name is changed to point at the private network (and at metadata).
  io.answers.set("rebind.example.com", ["169.254.169.254"]);
  await start(world, pool);
  const run = await pool.deliver();
  assert.equal(run.gave_up, 1);
  assert.equal(io.sent.length, 0, "nothing was sent");
  const hook = (await call(pool, "GET", `/v1/treasuries/${treasury}/webhooks`)).json
    .items[0] as Loose;
  assert.match(hook.last.result, /refused: .*link-local/);
  // The name is resolved once per delivery: the connection uses that answer.
  io.answers.set("rebind.example.com", ["93.184.216.34"]);
  const next = world.smartDraft(T0 + 60);
  await call(pool, "POST", "/v1/proposals", {
    draft: next.draft,
    proof: world.proof(next.proposal, world.keys[0] as Keypair),
  });
  io.resolved.length = 0;
  await pool.deliver();
  assert.equal(io.resolved.filter((h) => h === "rebind.example.com").length, 1);
  assert.equal(io.sent[0]?.address, "93.184.216.34");
});

test("with the test switch, a real receiver on this machine gets a signed delivery; without it the same URL is refused", async () => {
  const received: { headers: Record<string, string | string[] | undefined>; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => {
      body += d;
    });
    req.on("end", () => {
      received.push({ headers: req.headers, body });
      res.statusCode = 204;
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}/hook`;
  try {
    const off = build();
    const [a0] = off.world.keys as [Keypair];
    const t0 = off.world.smartDraft().proposal.treasury;
    assert.equal((await register(off.pool, t0, a0, url, off.clock.t)).status, 422);

    const { world, pool, clock } = build({ allowLoopbackWebhooks: true, webhookIo: undefined });
    const [a] = world.keys as [Keypair];
    const { treasury } = world.smartDraft().proposal;
    const reg = (await register(pool, treasury, a, url, clock.t)).json as WebhookRegistered;
    assert.ok(reg.secret);
    await start(world, pool);
    const run = await pool.deliver();
    assert.equal(run.sent, 1, JSON.stringify(run));
    assert.equal(received.length, 1);
    const got = received[0];
    const ts = Number(got?.headers["x-mc-timestamp"]);
    assert.equal(
      got?.headers["x-mc-signature"],
      signBody(reg.secret as string, ts, got?.body ?? ""),
    );
    assert.equal(JSON.parse(got?.body ?? "{}").event.type, "proposal.created");
  } finally {
    server.close();
  }
});

/**
 * Start the pool program with this environment and wait for it to exit. A refusal comes in well under
 * a second of its own work, but a loaded or small machine can take many seconds only to load the
 * program's modules, so the wait is long; a start that really hangs is still ended, and reported as
 * a hang instead of as an empty answer.
 */
function startAndWait(env: NodeJS.ProcessEnv): { status: number | null; stderr: string } {
  const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
  const r = spawnSync(process.execPath, [cli], {
    env: { PATH: process.env.PATH ?? "", ...env },
    encoding: "utf8",
    timeout: 120_000,
  });
  assert.notEqual(r.error?.name, "Error", `the pool did not exit within 120 seconds: ${r.error}`);
  assert.equal(r.signal, null, `the pool was ended by ${r.signal}: it did not exit on its own`);
  return { status: r.status, stderr: r.stderr };
}

test("the pool refuses to start with the loopback switch on a hosted setup", {
  timeout: 600_000,
}, () => {
  for (const env of [
    { DATABASE_URL: "postgres://x" },
    { DATABASE_URL: "postgres://u:p@postgres.railway.internal:5432/railway" },
    { PORT: "8080" },
    { RAILWAY_ENVIRONMENT: "production" },
    { POOL_HOST: "0.0.0.0" },
  ]) {
    const r = startAndWait({
      POOL_ALLOW_LOOPBACK_WEBHOOKS: "1",
      POOL_DB: ":memory:",
      ...env,
    });
    assert.notEqual(r.status, 0, JSON.stringify(env));
    assert.match(r.stderr, /cannot be used on a hosted pool/, JSON.stringify(env));
  }
});

test("the pool refuses to start on Postgres without a secret key, in one sentence", {
  timeout: 300_000,
}, () => {
  const refused = startAndWait({ DATABASE_URL: "postgres://127.0.0.1:1/none" });
  assert.notEqual(refused.status, 0);
  assert.match(
    refused.stderr,
    /POOL_SECRET_KEY must be set when the pool keeps its data in Postgres/,
  );
  assert.doesNotMatch(refused.stderr, /not ready yet/, "it stops before it waits for the database");
});

test("a change to a treasury's webhooks is an event its other hooks and its feed show, naming the signer and never a URL", async () => {
  const { world, pool, io, clock, store } = build();
  const [a, b] = world.keys as [Keypair, Keypair];
  const { treasury } = world.smartDraft().proposal;
  const one = "https://one.example.com/hook";
  const two = "https://two.example.com/hook";
  await register(pool, treasury, a, one, clock.t);
  clock.t += 1;
  assert.equal((await register(pool, treasury, b, two, clock.t)).status, 201);

  const events = await call(pool, "GET", `/v1/treasuries/${treasury}/events?after=0`);
  assert.equal(events.status, 200);
  const changes = events.json.items.filter((e: Loose) => e.type === "webhook.changed");
  assert.equal(changes.length, 2);
  assert.equal(changes[1].webhook.action, "registered");
  assert.equal(changes[1].webhook.active, 2);
  assert.ok(!JSON.stringify(events.json).includes("example.com"), "no URL in the log");

  // The first hook is told of the second one; the second is not told of its own registration.
  await pool.deliver();
  const told = io.sent.filter((s) => s.url.host === "one.example.com");
  assert.equal(told.length, 1);
  assert.equal(JSON.parse(told[0]?.body ?? "{}").event.type, "webhook.changed");
  assert.equal(io.sent.filter((s) => s.url.host === "two.example.com").length, 0);

  // Registering the same URL again replaces its secret, and the list shows when.
  clock.t += 10;
  assert.equal((await register(pool, treasury, a, two, clock.t)).status, 201);
  const listed = await call(pool, "GET", `/v1/treasuries/${treasury}/webhooks`);
  const rotated = listed.json.items.filter((w: Loose) => w.rotatedAt !== undefined);
  assert.equal(rotated.length, 1);
  assert.equal(rotated[0].rotatedAt, clock.t);
  assert.equal((await store.webhooksOf(NET, treasury)).length, 2);
});
