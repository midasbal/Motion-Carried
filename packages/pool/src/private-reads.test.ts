import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PoolClient,
  type PoolError,
  READ_TOKEN_MAX_SECONDS,
  type ReadAccessAction,
  readAccessMessage,
  readTokenTarget,
  short,
  signMessage,
} from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import { render } from "./messages.js";
import { ROUTES } from "./routes/table.js";
import { txHashesOf } from "./store.js";
import { booksPool, idOf } from "./test-support/books-pool.js";
import type { Loose } from "./test-support/fixtures.js";
import { call, signed } from "./test-support/testkit.js";

type Harness = ReturnType<typeof booksPool>;

const open = (limits = {}): Harness => booksPool(limits, async () => ({ ok: true }));
const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });

/** A signed change of private reads by `world.keys[who]`, made a second after the last one. */
async function change(
  h: Harness,
  method: "POST" | "DELETE",
  path: string,
  action: ReadAccessAction,
  treasury: string,
  target: string,
  who = 0,
  extra: Loose = {},
) {
  h.clock.t += 1;
  const at = h.clock.t;
  const key = h.world.keys[who] as Keypair;
  const message = readAccessMessage(action, { network: "testnet", treasury, target, at });
  return call(h.pool, method, `/v1/treasuries/${treasury}${path}`, {
    at,
    proof: signMessage(message, key),
    ...extra,
  });
}

const turnOn = (h: Harness, t: string, who = 0) =>
  change(h, "POST", "/private", "on", t, "none", who);
const turnOff = (h: Harness, t: string, who = 0) =>
  change(h, "DELETE", "/private", "off", t, "none", who);
const issue = (h: Harness, t: string, who = 0, kind = "bearer", life = 3600) =>
  change(h, "POST", "/read-tokens", "issue", t, readTokenTarget(kind, life), who, {
    kind,
    lifetimeSeconds: life,
  });
const revoke = (h: Harness, t: string, id: string, who = 0) =>
  change(h, "DELETE", `/read-tokens/${id}`, "revoke", t, id, who);

/** A private classic treasury with one proposal, one event, a webhook and a book, and a token for it. */
async function privateTreasury(h: Harness) {
  const treasury = h.world.classicAccount.publicKey();
  const { proposal, draft } = h.world.classicDraft(h.clock.t);
  const made = await call(h.pool, "POST", "/v1/proposals", {
    draft,
    proof: h.world.proof(proposal, h.world.keys[0] as Keypair),
  });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  assert.equal((await call(h.pool, "POST", "/v1/treasuries", { treasury })).status, 200);
  await h.store.upsertWebhook(
    {
      id: "1".repeat(32),
      network: "testnet",
      treasury,
      url: "https://hooks.example.com/x",
      digest: "d".repeat(64),
      fingerprint: "hooks.example.com/0000000000",
      format: "json",
      events: [],
      labels: false,
      secret: null,
    },
    h.clock.t,
  );
  assert.equal((await turnOn(h, treasury)).status, 200);
  const issued = await issue(h, treasury);
  assert.equal(issued.status, 201, JSON.stringify(issued.json));
  return { treasury, proposal, token: issued.json.token as string, info: issued.json.info };
}

async function raw(h: Harness, path: string, headers: Record<string, string> = {}) {
  const res = await h.pool.handle(new Request(`http://pool.test${path}`, { headers }), {
    ip: "10.0.0.1",
  });
  return {
    status: res.status,
    headers: [...res.headers].sort(([a], [b]) => a.localeCompare(b)),
    body: await res.text(),
  };
}

test("every read of a private treasury without a token is answered byte for byte as a treasury the pool never saw", async () => {
  const h = open();
  const p = await privateTreasury(h);
  const never = Keypair.random().publicKey();
  const txHash = txHashesOf(p.proposal)[0] as string;
  assert.ok(txHash);
  const unknownId = "e".repeat(64);
  const stale = `mcr_${"0".repeat(16)}_${"0".repeat(64)}`;
  const paths = [
    "/v1/proposals?treasury=ADDR",
    "/v1/proposals?treasury=ADDR&status=open&limit=5",
    "/v1/treasuries/ADDR/events",
    "/v1/treasuries/ADDR/events?after=0&limit=3",
    "/v1/treasuries/ADDR/feed.atom",
    `/v1/treasuries/ADDR/feed.atom?token=mcf_${"1".repeat(16)}_${"2".repeat(64)}`,
    "/v1/treasuries/ADDR/books",
    "/v1/treasuries/ADDR/movements",
    "/v1/treasuries/ADDR/statement",
    "/v1/treasuries/ADDR/webhooks",
    "/v1/treasuries/ADDR/read-tokens",
  ];
  const view = async (path: string, address: string, headers: Record<string, string> = {}) => {
    const r = await raw(h, path.replaceAll("ADDR", address), headers);
    const abbreviated = short(address);
    return { ...r, body: r.body.replaceAll(address, "ADDR").replaceAll(abbreviated, "ADDR") };
  };
  for (const headers of [{}, bearer(stale), { authorization: "Bearer nonsense" }]) {
    for (const path of paths) {
      const refused = await view(path, p.treasury, headers);
      assert.deepEqual(refused, await view(path, never, headers), path);
    }
    // A proposal of the treasury and an id nobody has; a transaction nobody else may see.
    assert.deepEqual(
      await raw(h, `/v1/proposals/${p.proposal.id}`, headers),
      await raw(h, `/v1/proposals/${unknownId}`, headers),
    );
    assert.deepEqual(
      await raw(h, `/v1/transactions/${txHash}`, headers),
      await raw(h, `/v1/transactions/${"f".repeat(64)}`, headers),
    );
  }
  // With the token the same reads give the treasury's data.
  const auth = bearer(p.token);
  assert.equal(
    (await call(h.pool, "GET", `/v1/proposals?treasury=${p.treasury}`, undefined, auth)).json.items
      .length,
    1,
  );
  assert.equal(
    (await call(h.pool, "GET", `/v1/proposals/${p.proposal.id}`, undefined, auth)).status,
    200,
  );
  assert.equal(
    (await call(h.pool, "GET", `/v1/transactions/${txHash}`, undefined, auth)).json.items.length,
    1,
  );
  assert.ok(
    (await call(h.pool, "GET", `/v1/treasuries/${p.treasury}/events`, undefined, auth)).json.items
      .length > 0,
  );
  assert.equal(
    (await call(h.pool, "GET", `/v1/treasuries/${p.treasury}/books`, undefined, auth)).status,
    200,
  );
  assert.equal(
    (await call(h.pool, "GET", `/v1/treasuries/${p.treasury}/webhooks`, undefined, auth)).json.items
      .length,
    1,
  );
  assert.equal(
    (await call(h.pool, "GET", `/v1/treasuries/${p.treasury}/read-tokens`, undefined, auth)).json
      .items.length,
    1,
  );
  const feed = await raw(h, `/v1/treasuries/${p.treasury}/feed.atom`, auth);
  assert.match(feed.body, /<entry>/);
});

test("a treasury that never turned private reads on is read as before", async () => {
  const h = open();
  const { proposal, draft } = h.world.classicDraft(h.clock.t);
  await call(h.pool, "POST", "/v1/proposals", {
    draft,
    proof: h.world.proof(proposal, h.world.keys[0] as Keypair),
  });
  const list = await call(h.pool, "GET", `/v1/proposals?treasury=${proposal.treasury}`);
  assert.equal(list.json.items.length, 1);
  assert.equal((await call(h.pool, "GET", "/v1/health")).status, 200);
  assert.equal(
    (await call(h.pool, "GET", `/v1/treasuries/${proposal.treasury}/read-tokens`)).json.items
      .length,
    0,
  );
});

test("a token is refused when it is wrong, expired, revoked or for another treasury, and a feed token reads the feed only", async () => {
  const h = open();
  const p = await privateTreasury(h);
  const other = Keypair.random().publicKey();
  assert.equal((await turnOn(h, other)).status, 200);
  const list = (headers: Record<string, string>, t = p.treasury) =>
    call(h.pool, "GET", `/v1/proposals?treasury=${t}`, undefined, headers).then(
      (r) => r.json.items.length,
    );

  assert.equal(await list(bearer(p.token)), 1);
  assert.equal(await list(bearer(p.token), other), 0, "a token opens its own treasury only");
  const flipped = p.token.endsWith("0") ? "1" : "0";
  assert.equal(await list(bearer(`${p.token.slice(0, -1)}${flipped}`)), 0, "a wrong secret");
  assert.equal(await list(bearer(`junk,${p.token}`)), 1, "the right token among others");
  const nine = [...Array(8).fill("junk"), p.token].join(",");
  assert.equal(await list(bearer(nine)), 0, "only the first eight are tried");

  // A feed token opens the feed from the URL and nothing else; a bearer token does not work in the URL.
  const feedToken = (await issue(h, p.treasury, 0, "feed")).json.token as string;
  const feedAt = (token: string, headers = {}) =>
    raw(h, `/v1/treasuries/${p.treasury}/feed.atom?token=${token}`, headers);
  assert.match((await feedAt(feedToken)).body, /<entry>/);
  assert.doesNotMatch((await feedAt(p.token)).body, /<entry>/);
  assert.match((await feedAt("x", bearer(p.token))).body, /<entry>/);
  assert.equal(
    await list(bearer(feedToken)),
    0,
    "a feed token in the header is not a bearer token",
  );
  const events = await call(
    h.pool,
    "GET",
    `/v1/treasuries/${p.treasury}/events?token=${feedToken}`,
  );
  assert.deepEqual(events.json.items, []);

  // Revoked by a signer; a token of another treasury cannot be revoked here.
  const wrong = await revoke(h, other, p.info.id);
  assert.equal(wrong.status, 404);
  assert.equal((await revoke(h, p.treasury, p.info.id)).status, 200);
  assert.equal(await list(bearer(p.token)), 0);
  assert.match((await feedAt(feedToken)).body, /<entry>/, "the feed token is a token of its own");

  // Expired: the life ends.
  const short = (await issue(h, p.treasury, 0, "bearer", 100)).json.token as string;
  assert.equal(await list(bearer(short)), 1);
  h.clock.t += 101;
  assert.equal(await list(bearer(short)), 0);
});

test("turning private reads on, issuing and revoking need a current signer's fresh proof, once", async () => {
  const h = open();
  const t = h.world.classicAccount.publicKey();
  const at = h.clock.t;
  const sign = (key: Keypair, time: number) =>
    signMessage(
      readAccessMessage("on", { network: "testnet", treasury: t, target: "none", at: time }),
      key,
    );
  const key = h.world.keys[0] as Keypair;
  const post = (body: Loose) => call(h.pool, "POST", `/v1/treasuries/${t}/private`, body);

  assert.equal(
    (await post({ at, proof: sign(h.world.outsider, at) })).json.error.code,
    "not_a_signer",
  );
  assert.equal(
    (await post({ at: at - 5000, proof: sign(key, at - 5000) })).json.error.code,
    "proof_invalid",
  );
  assert.equal(
    (await post({ at: at + 1, proof: sign(key, at) })).json.error.code,
    "proof_invalid",
    "the time is part of the message",
  );
  assert.equal((await post({ proof: sign(key, at) })).status, 400);
  assert.equal(
    (await issue(h, t)).json.error.code,
    "wrong_state",
    "issuing needs private reads on",
  );
  assert.equal((await revoke(h, t, "a".repeat(16))).json.error.code, "wrong_state");

  assert.deepEqual((await post({ at, proof: sign(key, at) })).json, { private: true });
  const again = await post({ at, proof: sign(key, at) });
  assert.equal(again.json.error.code, "proof_invalid", "a proof works once");
  assert.equal((await turnOn(h, t)).status, 200, "on again is a no-op");
  assert.equal((await issue(h, t, 1)).status, 201, "any current signer may issue");

  const tooLong = await issue(h, t, 0, "bearer", READ_TOKEN_MAX_SECONDS + 1);
  assert.equal(tooLong.status, 400);
  assert.equal((await issue(h, t, 0, "other")).status, 400);
  const body = await call(h.pool, "POST", `/v1/treasuries/${t}/read-tokens`, { kind: "bearer" });
  assert.equal(body.status, 400);
});

test("turning private reads off revokes every token; turning them on again does not bring them back", async () => {
  const h = open();
  const p = await privateTreasury(h);
  const auth = bearer(p.token);
  const read = () =>
    call(h.pool, "GET", `/v1/proposals?treasury=${p.treasury}`, undefined, auth).then(
      (r) => r.json.items.length,
    );
  assert.equal(await read(), 1);
  assert.equal((await turnOff(h, p.treasury)).json.private, false);
  const open2 = await call(h.pool, "GET", `/v1/proposals?treasury=${p.treasury}`);
  assert.equal(open2.json.items.length, 1, "public again, no token needed");
  assert.equal((await h.store.getReadToken(p.info.id))?.revokedAt !== undefined, true);
  await turnOn(h, p.treasury);
  assert.equal(await read(), 0, "the old token stays revoked");
});

test("the caps: tokens per treasury and private treasuries per pool", async () => {
  const h = open({ readTokensPerTreasury: 2, privateTreasuries: 1 });
  const t = h.world.classicAccount.publicKey();
  assert.equal((await turnOn(h, t)).status, 200);
  assert.equal((await turnOn(h, Keypair.random().publicKey())).status, 413);
  assert.equal((await issue(h, t)).status, 201);
  const second = await issue(h, t);
  assert.equal(second.status, 201);
  assert.equal((await issue(h, t)).json.error.code, "wrong_state");
  assert.equal((await revoke(h, t, second.json.info.id)).status, 200);
  assert.equal((await issue(h, t)).status, 201, "a revoked token frees its place");
});

test("a signer who is removed takes the tokens they issued with them: at the next check and in the sweep", async () => {
  const h = open();
  const t = h.world.classicAccount.publicKey();
  await turnOn(h, t);
  const a = (await issue(h, t, 0)).json;
  const b = (await issue(h, t, 1)).json;
  const c = (await issue(h, t, 1)).json;
  const list = (token: string) =>
    call(h.pool, "GET", `/v1/treasuries/${t}/read-tokens`, undefined, bearer(token)).then(
      (r) => r.json.items.length,
    );
  assert.equal(await list(a.token), 3);
  const signers = h.world.chain.classic.account.signers;
  const without = (key: Keypair) => ({
    ...h.world.chain.classic,
    account: {
      ...h.world.chain.classic.account,
      signers: signers.filter((s) => s.key !== key.publicKey()),
    },
  });

  // Signer 1 is removed. The sweep finds their tokens without anyone reading, once a second reading
  // some minutes later agrees: a classic reading carries no ledger time, so one is not certain enough.
  h.world.chain.classic = without(h.world.keys[1] as Keypair);
  assert.equal(
    (await h.pool.sweep()).revokedTokens,
    0,
    "one reading that misses the issuer keeps the token",
  );
  assert.equal((await h.store.getReadToken(b.info.id))?.revokedAt, undefined);
  h.clock.t += 301;
  const swept = await h.pool.sweep();
  assert.equal(swept.revokedTokens, 2);
  assert.equal((await h.store.getReadToken(b.info.id))?.revokedAt !== undefined, true);
  assert.equal((await h.store.getReadToken(c.info.id))?.revokedAt !== undefined, true);
  assert.equal(await list(a.token), 3, "a token of a signer who stays still works");
  assert.equal(await list(b.token), 0);

  // Signer 0 is removed. A reader notices when the last check is old enough, not before.
  h.world.chain.classic = without(h.world.keys[0] as Keypair);
  assert.equal(await list(a.token), 3, "the last check is still fresh");
  h.clock.t += 301;
  assert.equal(await list(a.token), 3, "the first reading that misses the issuer keeps the token");
  h.clock.t += 301;
  assert.equal(await list(a.token), 0);
  assert.equal((await h.store.getReadToken(a.info.id))?.revokedAt !== undefined, true);
});

test("when the chain cannot be read, the last good check of the issuer is trusted for an hour and not longer", async () => {
  const h = open();
  const t = h.world.classicAccount.publicKey();
  await turnOn(h, t);
  const long = (await issue(h, t, 0, "bearer", 86_400)).json.token as string;
  const read = () =>
    call(h.pool, "GET", `/v1/treasuries/${t}/read-tokens`, undefined, bearer(long)).then(
      (r) => r.json.items.length,
    );
  assert.equal(await read(), 1, "checked now");
  h.world.chain.failReads = true;
  h.clock.t += 301;
  assert.equal(await read(), 1, "the chain is down; the check from 301 seconds ago is trusted");
  h.clock.t += 3300;
  assert.equal(await read(), 0, "the last good check is older than an hour");
  h.world.chain.failReads = false;
  assert.equal(await read(), 1, "the chain is back, the signer is still one");
});

test("a stranger's registration of a kept book is answered the same for a private and a public treasury, with no status", async () => {
  const h = open();
  const p = await privateTreasury(h);
  const publicId = idOf("B");
  assert.equal((await call(h.pool, "POST", "/v1/treasuries", { treasury: publicId })).status, 200);
  const ask = async (treasury: string, headers: Record<string, string> = {}) =>
    call(h.pool, "POST", "/v1/treasuries", { treasury }, headers);
  const open1 = await ask(publicId);
  const closed = await ask(p.treasury);
  assert.equal(open1.status, 200);
  assert.equal(closed.status, 200);
  assert.deepEqual(open1.json, { treasury: publicId, kept: true });
  assert.deepEqual(closed.json, { treasury: p.treasury, kept: true });
  assert.equal(open1.headers.get("etag"), closed.headers.get("etag"));
  // A reader with a token gets the same answer; the status is a read, which the token opens.
  assert.deepEqual((await ask(p.treasury, bearer(p.token))).json, closed.json);
  assert.equal((await call(h.pool, "GET", `/v1/treasuries/${p.treasury}/books`)).status, 404);
  const read = await call(
    h.pool,
    "GET",
    `/v1/treasuries/${p.treasury}/books`,
    undefined,
    bearer(p.token),
  );
  assert.equal(read.status, 200);
  assert.equal(read.json.treasury, p.treasury);
});

test("a stranger asking for an earlier start on a kept book is refused the same for a private and a public treasury", async () => {
  const h = open();
  const p = await privateTreasury(h);
  const publicId = idOf("B");
  await call(h.pool, "POST", "/v1/treasuries", { treasury: publicId });
  for (const treasury of [p.treasury, publicId]) {
    const r = await call(h.pool, "POST", "/v1/treasuries", { treasury, fromLedger: 1 });
    assert.equal(r.status, 200, "a classic book has no earlier start to ask for");
    assert.deepEqual(r.json, { treasury, kept: true });
  }
});

/** The 64 hex characters of a token that must never appear anywhere. */
const secretOf = (token: string): string => token.slice(-64);

test("turning private reads on or off, issuing a token and revoking one are events that name the signer and the token, never its value", async () => {
  const h = open();
  const { treasury: t, token: first, info } = await privateTreasury(h);
  const feed = (await issue(h, t, 1, "feed")).json;
  const second = (await issue(h, t, 1)).json;
  assert.equal((await revoke(h, t, info.id, 0)).status, 200);
  const unknown = await revoke(h, t, "f".repeat(16), 0);
  assert.equal(unknown.status, 404, "a token the treasury does not have changes nothing");

  const log = async (headers: Record<string, string> = {}) =>
    (await call(h.pool, "GET", `/v1/treasuries/${t}/events?after=0&limit=100`, undefined, headers))
      .json.items as Loose[];
  const accessOf = (items: Loose[]) =>
    items.filter((e) => e.type === "access.changed").map((e) => e.access);
  assert.deepEqual(await log(), [], "a stranger reads no events of a private treasury");
  const signers = h.world.keys.map((k) => short(k.publicKey()));
  assert.deepEqual(accessOf(await log(bearer(second.token))), [
    { action: "on", by: signers[0], active: 0 },
    { action: "issue", by: signers[0], active: 1, token: { id: info.id, kind: "bearer" } },
    { action: "issue", by: signers[1], active: 2, token: { id: feed.info.id, kind: "feed" } },
    { action: "issue", by: signers[1], active: 3, token: { id: second.info.id, kind: "bearer" } },
    { action: "revoke", by: signers[0], active: 2, token: { id: info.id, kind: "bearer" } },
  ]);

  // Turning private reads off is the last entry of the treasury's own log, and the log is public again.
  assert.equal((await turnOff(h, t, 1)).status, 200);
  const newest = await call(h.pool, "GET", `/v1/treasuries/${t}/events?limit=1`);
  assert.deepEqual(newest.json.items[0].access, { action: "off", by: signers[1], active: 0 });

  // Nothing a reader or a receiver sees holds a token value.
  const atom = await raw(h, `/v1/treasuries/${t}/feed.atom`);
  assert.match(atom.body, /private reads turned off/);
  assert.match(atom.body, /a feed token was issued/);
  const claimed = await h.store.claimDeliveries(h.clock.t + 10 ** 6, 100, 0);
  const told = claimed.filter((d) => d.event.type === "access.changed");
  assert.equal(told.length, 6, "the treasury's webhook hears every change");
  const everything = [
    JSON.stringify(await log()),
    atom.body,
    ...told.flatMap((d) =>
      (["json", "slack", "discord"] as const).map((f) => render(f, d.event, {}).body),
    ),
  ].join("\n");
  for (const token of [first, feed.token, second.token]) {
    assert.ok(!everything.includes(secretOf(token)), "no token secret");
    assert.ok(!everything.includes(token), "no token");
  }
  assert.match(everything, new RegExp(info.id), "a token is named by its id");
});

test("a browser may send the Authorization header to the pool", async () => {
  const h = open();
  const res = await h.pool.handle(
    new Request("http://pool.test/v1/proposals", {
      method: "OPTIONS",
      headers: { "access-control-request-method": "GET" },
    }),
  );
  assert.match(res.headers.get("access-control-allow-headers") ?? "", /authorization/);
});

test("a proposal id of a private treasury gets the unknown-id answer from every write route too, until a token is shown", async () => {
  const h = open();
  const { proposal, draft } = h.world.smartDraft();
  const [a, b] = h.world.keys as [Keypair, Keypair];
  const made = await call(h.pool, "POST", "/v1/proposals", {
    draft,
    proof: h.world.proof(proposal, a),
  });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  assert.equal((await turnOn(h, proposal.treasury)).status, 200);
  const token = (await issue(h, proposal.treasury)).json.token as string;
  const unknown = "e".repeat(64);
  const target = (id: string) => ({ id, network: "testnet" as const, treasury: proposal.treasury });
  const bodyFor = (route: string, id: string): Loose => {
    switch (route) {
      case "executions":
        return { chunk: 0, txHash: "ab".repeat(32) };
      case "approvals":
        return { session: h.world.smartSession(proposal, b) };
      case "cancel":
        return signed("cancel", target(id), a, h.clock.t);
      default:
        return { signer: h.world.signerIdOf(b), ...signed("withdraw", target(id), b, h.clock.t) };
    }
  };
  const send = async (route: string, id: string, headers: Record<string, string> = {}) => {
    const r = await h.pool.handle(
      new Request(`http://pool.test/v1/proposals/${id}/${route}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(bodyFor(route, proposal.id)),
      }),
      { ip: "10.0.0.2" },
    );
    return {
      status: r.status,
      body: (await r.text()).replaceAll(id, "ID"),
    };
  };
  for (const route of ["executions", "approvals", "cancel", "withdraw"]) {
    const refused = await send(route, proposal.id);
    assert.equal(refused.status, 404, `${route}: ${refused.body}`);
    assert.deepEqual(refused, await send(route, unknown), route);
    const stale = bearer(`mcr_${"0".repeat(16)}_${"0".repeat(64)}`);
    assert.deepEqual(await send(route, proposal.id, stale), refused, `${route} with a stale token`);
  }
  // With the treasury's token the same calls reach the proposal.
  const seen = await send("executions", proposal.id, bearer(token));
  assert.notEqual(seen.status, 404, seen.body);
  const approved = await send("approvals", proposal.id, bearer(token));
  assert.equal(approved.status, 200, approved.body);
});

test("a signer's client approves and records an execution of a proposal of a private treasury with the token it holds, and is refused without one", async () => {
  const h = open();
  const { proposal, draft } = h.world.smartDraft();
  const [a, b] = h.world.keys as [Keypair, Keypair];
  assert.equal(
    (await call(h.pool, "POST", "/v1/proposals", { draft, proof: h.world.proof(proposal, a) }))
      .status,
    201,
  );
  assert.equal((await turnOn(h, proposal.treasury)).status, 200);
  const token = (await issue(h, proposal.treasury)).json.token as string;
  const through: typeof fetch = async (input, init) =>
    h.pool.handle(new Request(String(input), init), { ip: "10.0.0.3" });
  const clientWith = (tokens: string[]) =>
    new PoolClient({
      baseUrl: "http://pool.test",
      fetch: through,
      chain: false,
      readTokens: () => tokens,
    });
  const holder = clientWith([token]);
  const stranger = clientWith([]);
  const session = h.world.smartSession(proposal, b);
  await assert.rejects(
    stranger.postApprovals(proposal.id, session),
    (e: Error) => (e as PoolError).code === "not_found",
  );
  const approved = await holder.postApprovals(proposal.id, session);
  assert.equal(approved.proposal.approvals.length, 1);
  // A hint that a transaction ran the chunk reaches the proposal too (the chain does not show it, so it stays pending).
  const hint = await holder.recordExecution(proposal.id, 0, "ab".repeat(32));
  assert.equal(hint.settled, false);
  await assert.rejects(
    stranger.recordExecution(proposal.id, 0, "ab".repeat(32)),
    (e: Error) => (e as PoolError).code === "not_found",
  );
});

test("every read route that names a treasury, a proposal or a transaction is one the byte-for-byte test above covers", () => {
  // A route added later fails here until it is added to the list the test above walks.
  const covered = new Set([
    "/v1/proposals",
    "/v1/proposals/{id}",
    "/v1/transactions/{hash}",
    "/v1/treasuries/{address}/events",
    "/v1/treasuries/{address}/feed.atom",
    "/v1/treasuries/{address}/books",
    "/v1/treasuries/{address}/movements",
    "/v1/treasuries/{address}/statement",
    "/v1/treasuries/{address}/webhooks",
    "/v1/treasuries/{address}/read-tokens",
  ]);
  const reads = ROUTES.filter((r) => r.method === "GET" && r.path !== "/v1/health").map(
    (r) => r.path,
  );
  assert.deepEqual(
    reads.filter((p) => !covered.has(p)),
    [],
    "a read route the private-reads test does not walk",
  );
  assert.deepEqual(
    [...covered].filter((p) => !reads.includes(p)),
    [],
    "a path the test walks that is no longer a route",
  );
});

test("posting a stored proposal of a private treasury again shows its view only to a reader the treasury lets in", async () => {
  const h = open();
  const { proposal, draft } = h.world.smartDraft();
  const [a] = h.world.keys as [Keypair];
  const post = (headers: Record<string, string> = {}) =>
    call(h.pool, "POST", "/v1/proposals", { draft, proof: h.world.proof(proposal, a) }, headers);
  assert.equal((await post()).status, 201);
  // Public treasury: the stored view comes back, as before.
  assert.equal((await post()).status, 200);
  assert.equal((await turnOn(h, proposal.treasury)).status, 200);
  const token = (await issue(h, proposal.treasury)).json.token as string;
  // The creator is still a signer but shows no token: the view is not given.
  const signerOnly = await post();
  assert.notEqual(signerOnly.status, 200, JSON.stringify(signerOnly.json));
  assert.equal(signerOnly.json.proposal, undefined);
  // With the treasury's token the view comes back.
  assert.equal((await post(bearer(token))).status, 200);
  // The creator is removed from every rule: with no token the same request is the refusal a new
  // draft by a stranger gets, and says nothing of a stored proposal.
  const rule = h.world.chain.smart.rules[0];
  assert.ok(rule);
  const kept = rule.signers.filter((_, i) => i !== 0);
  h.world.chain.smart = {
    ...h.world.chain.smart,
    rules: [{ ...rule, signers: kept, signerIds: kept.map((_, i) => i) }],
  };
  const former = await post();
  assert.equal(former.status, 403, JSON.stringify(former.json));
  assert.equal(former.json.error?.code ?? former.json.code, "not_a_signer");
  const fresh = h.world.smartDraft(draft.createdAt + 1);
  const stranger = await call(h.pool, "POST", "/v1/proposals", {
    draft: fresh.draft,
    proof: h.world.proof(fresh.proposal, a),
  });
  assert.deepEqual(former.json, stranger.json);
});
