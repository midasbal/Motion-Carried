import assert from "node:assert/strict";
import { test } from "node:test";
import { READ_TOKENS_PER_REQUEST } from "@motion-carried/core";
import { checkIssuer, hashOfSecret, presentedTokens } from "./auth.js";
import { TtlMap } from "./ttl-map.js";

const token = (kind: "r" | "f", n: number): string =>
  `mc${kind}_${n.toString(16).padStart(16, "0")}_${"ab".repeat(32)}`;
const get = (path: string, authorization?: string): Request =>
  new Request(`http://pool.test${path}`, {
    ...(authorization === undefined ? {} : { headers: { authorization } }),
  });

test("bearer tokens are read from the Authorization header, up to eight, and only well formed ones", () => {
  const a = token("r", 1);
  const b = token("r", 2);
  assert.deepEqual(presentedTokens(get("/x", `Bearer ${a}`), false), [
    { token: a, kind: "bearer" },
  ]);
  assert.deepEqual(presentedTokens(get("/x", `bearer  junk, ${a} ,${b}`), false), [
    { token: a, kind: "bearer" },
    { token: b, kind: "bearer" },
  ]);
  assert.deepEqual(presentedTokens(get("/x", `Basic ${a}`), false), []);
  assert.deepEqual(presentedTokens(get("/x"), false), []);
  const many = Array.from({ length: READ_TOKENS_PER_REQUEST + 1 }, (_, i) => token("r", i));
  assert.equal(
    presentedTokens(get("/x", `Bearer ${many.join(",")}`), false).length,
    READ_TOKENS_PER_REQUEST,
    "a ninth token is never tried",
  );
});

test("a feed token is read from the URL on the feed route only", () => {
  const f = token("f", 3);
  assert.deepEqual(presentedTokens(get(`/x?token=${f}`), true), [{ token: f, kind: "feed" }]);
  assert.deepEqual(presentedTokens(get(`/x?token=${f}`), false), []);
  assert.deepEqual(presentedTokens(get("/x?token=short"), true), []);
});

test("a token's secret is kept as a SHA-256 hash", () => {
  assert.equal(
    hashOfSecret("ab"),
    "fb8e20fc2e4c3f248c60c39bd652f3c1347298bb977b8b4d5903b85055620603",
  );
});

/** A pool context with only what the issuer check touches, and a clock the test moves. */
function issuerWorld(state: unknown) {
  const clock = { t: 10_000 };
  const revoked: string[] = [];
  const ctx = {
    now: () => clock.t,
    issuerChecks: new TtlMap(3600, 100, () => clock.t),
    issuerAbsent: new TtlMap(3600, 100, () => clock.t),
    chain: {
      network: { name: "testnet" },
      state: async () => state,
      masterKeyCanSign: async () => true,
    },
    store: {
      revokeReadToken: async (id: string) => {
        revoked.push(id);
      },
    },
  };
  return { ctx: ctx as never, clock, revoked };
}

const grant = {
  id: "t1",
  network: "testnet",
  treasury: "CBZVR662IBISCJXMRHYOQSC26I6TTJKRTT4LKEHKKFE6CVTYJ5ZU4JX4",
  kind: "bearer",
  hash: "00",
  issuer: "delegated:GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H",
  issuedAt: 10_000,
  expiresAt: 99_999,
} as never;

test("a reading older than the grant, or one that does not say when its ledger closed, never revokes a read token", async () => {
  const behind = issuerWorld({ ledger: 5, closeTime: 9_000, wasmHash: "aa", rules: [] });
  assert.equal(await checkIssuer(behind.ctx, grant, { fresh: true }), "unreadable");
  assert.deepEqual(behind.revoked, [], "a node behind the grant is a failed read");
  const silent = issuerWorld({ ledger: 5, wasmHash: "aa", rules: [] });
  assert.equal(await checkIssuer(silent.ctx, grant, { fresh: true }), "unreadable");
  assert.deepEqual(silent.revoked, []);
});

test("a reading at or after the grant that misses the issuer revokes the token, and a lagging one earlier does not undo a good answer", async () => {
  const caught = issuerWorld({ ledger: 9, closeTime: 10_000, wasmHash: "aa", rules: [] });
  assert.equal(await checkIssuer(caught.ctx, grant, { fresh: true }), "revoked");
  assert.deepEqual(caught.revoked, ["t1"]);
  // After a good answer, a later lagging reading leaves the token as it was.
  const world = issuerWorld({
    ledger: 5,
    closeTime: 10_001,
    wasmHash: "aa",
    rules: [
      {
        id: 1,
        name: "g",
        scope: { kind: "default" },
        validUntil: null,
        signers: [
          {
            kind: "delegated",
            address: "GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H",
          },
        ],
        policies: [],
      },
    ],
  });
  assert.equal(await checkIssuer(world.ctx, grant, { fresh: true }), "ok");
  (world.ctx as { chain: { state: () => Promise<unknown> } }).chain.state = async () => ({
    ledger: 4,
    closeTime: 9_990,
    wasmHash: "aa",
    rules: [],
  });
  world.clock.t += 400;
  assert.equal(await checkIssuer(world.ctx, grant, { fresh: true }), "ok");
  assert.deepEqual(world.revoked, []);
});
