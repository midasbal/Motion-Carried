import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type PoolEvent,
  signMessage,
  verifyWebhookSignature,
  type WebhookRegistered,
  webhookMessage,
  webhookUrlDigest,
} from "@motion-carried/core";
import type { Keypair } from "@stellar/stellar-sdk";
import { makeContext } from "./context.js";
import { makeDeliverer } from "./deliver.js";
import { createPool, type Pool } from "./handlers.js";
import { render, slackSafe } from "./messages.js";
import { SqliteStore } from "./sqlite.js";
import type { OutgoingRequest, WebhookIo } from "./ssrf.js";
import { type Loose, makeWorld, T0, type World } from "./test-support/fixtures.js";
import { skipNotices } from "./test-support/notices.js";
import { call } from "./test-support/testkit.js";

const NET = "testnet" as const;

class FakeIo implements WebhookIo {
  answers = new Map<string, string[]>();
  /** Names whose lookup never answers. */
  hang = new Set<string>();
  /** Addresses that refuse the connection. */
  broken = new Set<string>();
  sendDelayMs = 0;
  sent: OutgoingRequest[] = [];
  tried: string[] = [];
  resolved: string[] = [];
  active = new Map<string, number>();
  mostAtOnce = new Map<string, number>();
  async resolve(host: string): Promise<readonly string[]> {
    this.resolved.push(host);
    if (this.hang.has(host)) return new Promise<never>(() => {});
    return this.answers.get(host) ?? ["93.184.216.34"];
  }
  async send(r: OutgoingRequest) {
    this.tried.push(r.address);
    const host = r.url.hostname;
    const now = (this.active.get(host) ?? 0) + 1;
    this.active.set(host, now);
    this.mostAtOnce.set(host, Math.max(this.mostAtOnce.get(host) ?? 0, now));
    try {
      if (this.sendDelayMs > 0) await new Promise((res) => setTimeout(res, this.sendDelayMs));
      if (this.broken.has(r.address)) throw new Error("connection refused");
      this.sent.push(r);
      return { status: 204 };
    } finally {
      this.active.set(host, (this.active.get(host) ?? 1) - 1);
    }
  }
}

function build(limits: Record<string, number> = {}) {
  const world = makeWorld();
  const store = new SqliteStore(":memory:");
  const io = new FakeIo();
  const clock = { t: T0 };
  const opts = {
    store,
    chain: world.chain,
    now: () => clock.t,
    webhookIo: io,
    autoDeliver: false,
    limits: { refreshSeconds: 0, ...limits },
  };
  const pool: Pool = createPool(opts);
  /** A deliverer with its own clocks, over the same store. */
  const deliverer = (tuning: Parameters<typeof makeDeliverer>[1]) =>
    makeDeliverer(makeContext(opts), tuning);
  return { world, store, io, clock, pool, deliverer };
}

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

async function start(world: World, pool: Pool, at = T0): Promise<string> {
  const [a] = world.keys;
  const { proposal, draft } = world.smartDraft(at);
  const made = await call(pool, "POST", "/v1/proposals", {
    draft,
    proof: world.proof(proposal, a as Keypair),
  });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  return proposal.id;
}

// ---------------------------------------------------------------- a proof works once

test("a registration proof replayed inside its window is refused, and does not issue a new secret", async () => {
  const { world, pool, store, clock } = build();
  const [a] = world.keys as [Keypair];
  const { treasury } = world.smartDraft().proposal;
  const url = "https://hooks.example.com/services/one";
  const proof = signMessage(
    webhookMessage("register", {
      network: NET,
      treasury,
      target: webhookUrlDigest(url),
      at: clock.t,
    }),
    a,
  );
  const body = { url, format: "json", at: clock.t, proof };
  const path = `/v1/treasuries/${treasury}/webhooks`;
  const first = await call(pool, "POST", path, body);
  assert.equal(first.status, 201, JSON.stringify(first.json));
  const stored = (await store.webhooksOf(NET, treasury))[0];

  // Someone who captured the request sends it again a moment later.
  clock.t += 30;
  const replay = await call(pool, "POST", path, body);
  assert.equal(replay.status, 401);
  assert.equal(replay.json.error.code, "proof_invalid");
  assert.match(replay.json.error.message, /already used/);
  assert.equal((await store.webhooksOf(NET, treasury))[0]?.secret, stored?.secret);
  assert.equal(replay.json.secret, undefined);

  // The signer's next, fresh proof is a new request and works.
  const fresh = await register(pool, treasury, a, url, clock.t);
  assert.equal(fresh.status, 201);
  assert.notEqual(fresh.json.secret, first.json.secret);
});

test("a registration that is refused for another reason does not spend the proof", async () => {
  const { world, pool, io, clock } = build();
  const [a] = world.keys as [Keypair];
  const { treasury } = world.smartDraft().proposal;
  io.answers.set("later.example.com", ["10.0.0.9"]);
  assert.equal(
    (await register(pool, treasury, a, "https://later.example.com/x", clock.t)).status,
    422,
  );
  io.answers.set("later.example.com", ["93.184.216.34"]);
  assert.equal(
    (await register(pool, treasury, a, "https://later.example.com/x", clock.t)).status,
    201,
  );
});

// ---------------------------------------------------------------- one receiver, many treasuries

test("one treasury may point two hooks at one host and no more, so it cannot fill a shared receiver for everyone; a shared chat service counts per channel", async () => {
  const { world, pool, clock } = build({ webhooksPerTreasury: 20 });
  const [a] = world.keys as [Keypair];
  const smart = world.smartDraft().proposal.treasury;
  const classic = world.classicAccount.publicKey();
  const host = (n: number) => `https://victim.example.com/p${n}`;
  for (const n of [1, 2])
    assert.equal((await register(pool, smart, a, host(n), clock.t)).status, 201);
  const third = await register(pool, smart, a, host(3), clock.t);
  assert.equal(third.status, 409);
  assert.match(third.json.error.message, /2 webhooks at that host/);
  for (const n of [4, 5]) {
    const r = await register(pool, classic, world.classicAccount, host(n), clock.t);
    assert.equal(r.status, 201, `another treasury still finds room: ${JSON.stringify(r.json)}`);
  }
  const sixth = await register(pool, smart, a, host(6), clock.t);
  assert.equal(sixth.status, 409);
  assert.equal(
    (await register(pool, smart, a, "https://other.example.com/p1", clock.t)).status,
    201,
    "another host is unaffected",
  );
  clock.t += 1;
  assert.equal(
    (await register(pool, smart, a, host(1), clock.t)).status,
    201,
    "an existing hook can be registered again at the cap",
  );
  // Thousands of unrelated teams use one chat host, each with its own channel path.
  for (let n = 1; n <= 7; n++) {
    const r = await register(pool, smart, a, `https://hooks.slack.com/services/T/B/${n}`, clock.t, {
      format: "slack",
    });
    assert.equal(r.status, 201, `channel ${n}`);
  }
});

test("registering again keeps a hook's failure count, so it is not a way to reset it", async () => {
  const { world, pool, io, store, clock } = build();
  const [a] = world.keys as [Keypair];
  const { treasury } = world.smartDraft().proposal;
  const url = "https://flaky.example.com/x";
  assert.equal((await register(pool, treasury, a, url, clock.t)).status, 201);
  io.broken.add("93.184.216.34");
  await start(world, pool);
  const deliver = pool.deliver;
  await deliver();
  const hook = (await store.webhooksOf(NET, treasury))[0];
  assert.equal(hook?.failStreak, 1);
  clock.t += 1;
  assert.equal((await register(pool, treasury, a, url, clock.t)).status, 201);
  assert.equal((await store.webhooksOf(NET, treasury))[0]?.failStreak, 1);
});

test("a receiver is sent to a few times at once and then made to wait, without the hook being blamed", async () => {
  const { world, pool, io, store, clock, deliverer } = build();
  const [a, b, c] = world.keys as [Keypair, Keypair, Keypair];
  const { treasury } = world.smartDraft().proposal;
  await register(pool, treasury, a, "https://hooks.example.com/one", clock.t);
  const id = await start(world, pool);
  for (const k of [b, c]) {
    await call(pool, "POST", `/v1/proposals/${id}/approvals`, {
      session: world.smartSession(world.smartDraft().proposal, k),
    });
  }
  const run = deliverer({ hostBurst: 2, hostRefillSeconds: 1000 });
  const first = await run();
  assert.equal(first.sent, 2, JSON.stringify(first));
  assert.equal(first.deferred, 2);
  const hook = (await store.webhooksOf(NET, treasury))[0];
  assert.equal(hook?.failStreak, 0, "a held-back send is not a failure");
  assert.equal(hook?.status, "active");
  clock.t += 1000;
  assert.equal((await run()).sent, 1);
  clock.t += 1000;
  assert.equal((await run()).sent, 1);
  assert.equal(io.sent.length, 4, "every event arrived once");
  assert.ok(
    io.sent.every((s) => s.headers["x-mc-delivery-attempt"] === "1"),
    "waiting used no attempts",
  );
});

// ---------------------------------------------------------------- a slow name or host cannot hold the workers

test("a name that never resolves costs one deadline, not the whole run; its other deliveries wait for the next run", async () => {
  const { world, pool, io, store, clock, deliverer } = build();
  const [a] = world.keys as [Keypair];
  const { treasury } = world.smartDraft().proposal;
  await register(pool, treasury, a, "https://slow.example.com/a", clock.t);
  await register(pool, treasury, a, "https://ok.example.com/a", clock.t);
  await register(pool, treasury, a, "https://slow.example.com/b", clock.t);
  await skipNotices(store, clock.t);
  io.hang.add("slow.example.com");
  io.resolved.length = 0;
  await start(world, pool);
  const t0 = Date.now();
  const r = await deliverer({ dnsMs: 40, attemptMs: 400 })();
  assert.ok(Date.now() - t0 < 2000, "it did not wait for the resolver");
  assert.equal(r.sent, 1, JSON.stringify(r));
  assert.equal(r.retried, 1);
  assert.equal(r.deferred, 1);
  assert.equal(io.resolved.filter((h) => h === "slow.example.com").length, 1);
  const hooks = await store.webhooksOf(NET, treasury);
  const byUrl = (u: string) => hooks.find((h) => h.url === u);
  assert.match(byUrl("https://slow.example.com/a")?.lastResult ?? "", /did not resolve in time/);
  assert.equal(byUrl("https://slow.example.com/b")?.failStreak, 0, "the waiting one is not blamed");
  assert.equal(byUrl("https://ok.example.com/a")?.lastOk, true);
  // The held-back delivery is due again shortly.
  clock.t += 31;
  io.hang.clear();
  const again = await deliverer({})();
  assert.ok(again.sent >= 1);
});

test("one delivery per host at a time, while other hosts go on in parallel", async () => {
  const { world, pool, io, store, clock, deliverer } = build();
  const [a] = world.keys as [Keypair];
  const { treasury } = world.smartDraft().proposal;
  await register(pool, treasury, a, "https://same.example.com/a", clock.t);
  await register(pool, treasury, a, "https://same.example.com/b", clock.t);
  await register(pool, treasury, a, "https://other.example.com/a", clock.t);
  await skipNotices(store, clock.t);
  io.sendDelayMs = 40;
  await start(world, pool);
  const r = await deliverer({})();
  assert.equal(r.sent, 3);
  assert.equal(io.mostAtOnce.get("same.example.com"), 1);
  assert.equal(io.mostAtOnce.get("other.example.com"), 1);
});

// ---------------------------------------------------------------- more than the first address

test("delivery tries each vetted address in turn and stops at the first that answers", async () => {
  const { world, pool, io, store, clock } = build();
  const [a] = world.keys as [Keypair];
  const { treasury } = world.smartDraft().proposal;
  io.answers.set("multi.example.com", ["8.8.8.8", "1.1.1.1"]);
  await register(pool, treasury, a, "https://multi.example.com/x", clock.t);
  io.broken.add("8.8.8.8");
  await start(world, pool);
  const r = await pool.deliver();
  assert.equal(r.sent, 1, JSON.stringify(r));
  assert.deepEqual(io.tried, ["8.8.8.8", "1.1.1.1"]);
  assert.equal(io.sent[0]?.address, "1.1.1.1", "the connection is pinned to a vetted address");

  // When none answers the delivery is retried, not lost.
  io.broken.add("1.1.1.1");
  clock.t += 5;
  await start(world, pool, T0 + 5);
  const bad = await pool.deliver();
  assert.equal(bad.retried, 1);
  assert.match((await store.webhooksOf(NET, treasury))[0]?.lastResult ?? "", /connection failed/);
});

// ---------------------------------------------------------------- the public name of a hook

test("a hook's public fingerprint is random, so a guessed URL cannot be checked against it", async () => {
  const { world, pool, clock } = build();
  const [a] = world.keys as [Keypair];
  const smart = world.smartDraft().proposal.treasury;
  const classic = world.classicAccount.publicKey();
  const url = "https://hooks.example.com/services/guessable";
  const one = (await register(pool, smart, a, url, clock.t)).json as WebhookRegistered;
  const two = (await register(pool, classic, world.classicAccount, url, clock.t))
    .json as WebhookRegistered;
  const guess = `hooks.example.com/${webhookUrlDigest(url).slice(0, 10)}`;
  for (const w of [one.webhook, two.webhook]) {
    assert.match(w.fingerprint, /^hooks\.example\.com\/[0-9a-f]{10}$/);
    assert.notEqual(w.fingerprint, guess);
  }
  assert.notEqual(one.webhook.fingerprint, two.webhook.fingerprint);
  clock.t += 1;
  const again = (await register(pool, smart, a, url, clock.t)).json as WebhookRegistered;
  assert.equal(again.webhook.fingerprint, one.webhook.fingerprint, "stable for the same hook");
  const list = await call(pool, "GET", `/v1/treasuries/${smart}/webhooks`);
  assert.equal(list.json.items[0].fingerprint, one.webhook.fingerprint);
});

// ---------------------------------------------------------------- a label cannot ping or link

const event: PoolEvent = {
  seq: 1,
  id: "a".repeat(32),
  type: "proposal.created",
  network: NET,
  treasury: "C".padEnd(56, "A"),
  proposal: "b".repeat(64),
  short: "bbbbbbbb",
  at: T0,
};

const HOSTILE = [
  "@here @channel @everyone",
  "<!here> <!channel> <!everyone> <!subteam^S123|admins> <@U123ABC|bob> <#C123|general>",
  "`@here` ```@channel```",
  "[free money](https://evil.example/claim) and https://evil.example/x and www.evil.example",
  "&amp; &lt;!here&gt; <b>bold</b>",
];

test("a hostile label in the Slack format carries no mention, no link, no markup", () => {
  for (const label of HOSTILE) {
    const out = JSON.parse(render("slack", event, { label }).body).text as string;
    assert.ok(out.includes("Label:"), label);
    for (const bad of ["@", "<", ">", "`", "[", "]", "://"]) {
      assert.ok(
        !out.includes(bad),
        `${JSON.stringify(label)} left ${bad} in ${JSON.stringify(out)}`,
      );
    }
    assert.ok(!/www\./i.test(out), "no bare web address is left to link");
    assert.ok(!/&(?!amp;|lt;|gt;)/.test(out), "an ampersand is only ever an entity");
  }
  // The link we add ourselves is kept.
  const link = "https://stellar.expert/explorer/testnet/tx/abc";
  const out = JSON.parse(render("slack", event, { label: "@here", link }).body).text as string;
  assert.ok(out.endsWith(` ${link}`));
  // Ordinary labels stay readable.
  assert.match(slackSafe("Q3 grants (ops)"), /^Q3 grants \(ops\)$/);
});

test("the Discord format still switches every mention off", () => {
  const body = JSON.parse(render("discord", event, { label: "@everyone <@123>" }).body);
  assert.deepEqual(body.allowed_mentions, { parse: [] });
  assert.ok(!/(^|[^\\])@everyone/.test(body.content), "the text is escaped as well");
});

// ---------------------------------------------------------------- receivers can check a delivery

test("a receiver verifies a real delivery with the helper, and a changed, stale or wrongly keyed one fails", async () => {
  const { world, pool, io, clock } = build();
  const [a] = world.keys as [Keypair];
  const { treasury } = world.smartDraft().proposal;
  const reg = (await register(pool, treasury, a, "https://hooks.example.com/v", clock.t))
    .json as WebhookRegistered;
  const secret = reg.secret as string;
  await start(world, pool);
  assert.equal((await pool.deliver()).sent, 1);
  const sent = io.sent[0] as OutgoingRequest;
  const ts = Number(sent.headers["x-mc-timestamp"]);

  const ok = verifyWebhookSignature({ secret, body: sent.body, headers: sent.headers, now: ts });
  assert.deepEqual(ok, { ok: true, timestamp: ts });
  // The same check with the two values passed alone, and with a Headers object.
  assert.equal(
    verifyWebhookSignature({
      secret,
      body: sent.body,
      signature: sent.headers["x-mc-signature"] as string,
      timestamp: ts,
      now: ts + 10,
    }).ok,
    true,
  );
  assert.equal(
    verifyWebhookSignature({
      secret,
      body: sent.body,
      headers: new Headers(sent.headers as Record<string, string>),
      now: ts,
    }).ok,
    true,
  );
  const bad = (over: Partial<Parameters<typeof verifyWebhookSignature>[0]>) =>
    verifyWebhookSignature({ secret, body: sent.body, headers: sent.headers, now: ts, ...over });
  const changed = bad({ body: `${sent.body} ` });
  assert.equal(changed.ok, false);
  assert.match(changed.ok ? "" : changed.reason, /does not match/);
  assert.equal(bad({ secret: "0".repeat(64) }).ok, false);
  const stale = bad({ now: ts + 301 });
  assert.equal(stale.ok, false);
  assert.match(stale.ok ? "" : stale.reason, /replay/);
  assert.equal(bad({ now: ts + 301, toleranceSeconds: 600 }).ok, true);
  assert.equal(bad({ headers: {} }).ok, false);
  assert.equal(bad({ headers: { "x-mc-signature": "v1=00" } }).ok, false);
});
