import assert from "node:assert/strict";
import { test } from "node:test";
import { heldTokens, saveReadToken } from "./read-token.js";
import { ACCOUNT, FEED_TOKEN, fakePool, POOL_ERROR, TOKEN, testApp } from "./test-support.js";

const ID = "1".repeat(16);
const accepted = (over: Record<string, unknown> = {}) => ({
  items: [{ id: ID, kind: "bearer", issuer: "GISSUER", issuedAt: 10, expiresAt: 5000, ...over }],
});
const listPath = `/v1/treasuries/${ACCOUNT}/read-tokens`;
const input = (over: Partial<{ treasury: string; token: string; tabOnly: boolean }> = {}) => ({
  treasury: ACCOUNT,
  token: TOKEN,
  tabOnly: false,
  ...over,
});

test("a token the pool accepts is kept, and the answer never repeats it", async () => {
  const pool = fakePool({ [listPath]: accepted() });
  const app = testApp(pool);
  const out = await saveReadToken(app, input());
  assert.equal(out.saved, true);
  assert.ok(!out.message.includes(TOKEN));
  assert.equal(pool.calls[0]?.authorization, `Bearer ${TOKEN}`);
  const [row] = heldTokens(app);
  assert.equal(row?.shortId, ID.slice(0, 8));
  assert.equal(row?.where, "this browser");
  assert.ok(!JSON.stringify(row).includes(TOKEN));
  app.tokens.remove((row as NonNullable<typeof row>).ref);
  assert.equal(heldTokens(app).length, 0);
});

test("this tab only keeps it for the tab", async () => {
  const app = testApp(fakePool({ [listPath]: accepted() }));
  await saveReadToken(app, input({ tabOnly: true }));
  assert.equal(heldTokens(app)[0]?.where, "this tab only");
});

test("a feed token, a malformed token and a wrong address are refused before the pool is asked", async () => {
  const pool = fakePool({ [listPath]: accepted() });
  const app = testApp(pool);
  assert.match((await saveReadToken(app, input({ token: FEED_TOKEN }))).message, /feed token/);
  assert.match(
    (await saveReadToken(app, input({ token: "mcr_short" }))).message,
    /not a read token/,
  );
  assert.match(
    (await saveReadToken(app, input({ treasury: "hello" }))).message,
    /treasury address/,
  );
  assert.equal(pool.calls.length, 0);
  assert.equal(heldTokens(app).length, 0);
});

test("a token the pool does not accept for the treasury is not kept", async () => {
  for (const answer of [
    { items: [] },
    accepted({ revokedAt: 5 }),
    accepted({ expiresAt: 500 }),
    accepted({ kind: "feed" }),
    POOL_ERROR("not_found", "no"),
  ]) {
    const app = testApp(fakePool({ [listPath]: answer }));
    const out = await saveReadToken(app, input());
    assert.equal(out.saved, false);
    assert.match(out.message, /does not accept this token/);
    assert.equal(heldTokens(app).length, 0);
  }
});

test("a pool that cannot be reached is said so, and nothing is kept", async () => {
  const app = testApp({
    fetch: (async () => {
      throw new Error("offline");
    }) as typeof fetch,
    calls: [],
  });
  const out = await saveReadToken(app, input());
  assert.equal(out.saved, false);
  assert.match(out.message, /could not be asked/);
});
