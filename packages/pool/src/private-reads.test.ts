import assert from "node:assert/strict";
import { test } from "node:test";
import {
  READ_TOKEN_MAX_SECONDS,
  type ReadAccessAction,
  readAccessMessage,
  readTokenTarget,
  signMessage,
} from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import { txHashesOf } from "./store.js";
import { booksPool } from "./test-support/books-pool.js";
import type { Loose } from "./test-support/fixtures.js";
import { call } from "./test-support/testkit.js";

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
  assert.equal((await call(h.pool, "POST", "/v1/treasuries", { treasury })).status, 201);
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
    const short = `${address.slice(0, 4)}...${address.slice(-4)}`;
    return { ...r, body: r.body.replaceAll(address, "ADDR").replaceAll(short, "ADDR") };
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
  assert.equal(await list(bearer(`${p.token.slice(0, -1)}0`)), 0, "a wrong secret");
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

  // Signer 1 is removed. The sweep finds their tokens without anyone reading.
  h.world.chain.classic = without(h.world.keys[1] as Keypair);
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

test("a stranger cannot change the registration of a private treasury's kept book, a holder of a token can read it", async () => {
  const h = open();
  const p = await privateTreasury(h);
  const stranger = await call(h.pool, "POST", "/v1/treasuries", { treasury: p.treasury });
  assert.equal(stranger.status, 401);
  assert.equal(stranger.json.error.code, "proof_required");
  const holder = await call(
    h.pool,
    "POST",
    "/v1/treasuries",
    { treasury: p.treasury },
    bearer(p.token),
  );
  assert.equal(holder.status, 200);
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
