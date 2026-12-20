import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import { makeContext } from "./context.js";
import type { Io } from "./io.js";
import { poolKey, saveReadToken } from "./read-tokens.js";

const NOW = 1_800_000_000;
const POOL = "http://pool.test";
const treasury = StrKey.encodeContract(Buffer.alloc(32, 6));
const other = StrKey.encodeContract(Buffer.alloc(32, 7));
const tokenOf = (n: number): string => `mcr_${String(n).repeat(16)}_${String(n).repeat(64)}`;

function rig(t: {
  after: (f: () => void) => void;
  mock: { method: (o: object, n: string, f: (...a: never[]) => unknown) => void };
}) {
  const dir = mkdtempSync(join(tmpdir(), "carried-context-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seen: { path: string; authorization: string | null }[] = [];
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    seen.push({
      path: new URL(String(input)).pathname,
      authorization: new Headers(init?.headers).get("authorization"),
    });
    return new Response(JSON.stringify({ items: [], ok: true }), { status: 200 });
  });
  const err: string[] = [];
  const io: Io = {
    out() {},
    err: (x) => void err.push(x),
    terminal: undefined,
    stdinLine: async () => "",
  };
  const ctx = makeContext({ pool: `${POOL}/` }, io, { CARRIED_STATE_DIR: dir }, { now: () => NOW });
  const keep = (n: number, forTreasury: string, issuedAt: number): void =>
    saveReadToken(
      dir,
      {
        pool: poolKey(POOL),
        network: "testnet",
        treasury: forTreasury,
        token: tokenOf(n),
        id: String(n).repeat(16),
        issuer: "G",
        issuedAt,
        expiresAt: NOW + 1000,
      },
      NOW,
    );
  return { ctx, dir, seen, err, keep };
}

test("every pool read sends the tokens kept for the pool: the treasury's own for a treasury read, all of them for an id", async (t) => {
  const r = rig(t);
  r.keep(1, treasury, NOW - 20);
  r.keep(2, treasury, NOW - 10);
  r.keep(3, other, NOW - 30);
  const client = r.ctx.client(false);
  await client.list(treasury, { status: "open" });
  await client.events(other);
  await client.fetch("ab".repeat(32)).catch(() => undefined);
  await client.health();
  assert.deepEqual(
    r.seen.map((s) => s.authorization),
    [
      `Bearer ${tokenOf(2)},${tokenOf(1)}`,
      `Bearer ${tokenOf(3)}`,
      `Bearer ${tokenOf(2)},${tokenOf(1)},${tokenOf(3)}`,
      null,
    ],
  );
});

test("with no token kept nothing is sent, and a damaged file says so once and sends none", async (t) => {
  const r = rig(t);
  await r.ctx.client(false).list(treasury);
  assert.equal(r.seen[0]?.authorization, null);
  writeFileSync(join(r.dir, "read-tokens.json"), "not json");
  const client = r.ctx.client(false);
  await client.list(treasury);
  await client.events(treasury);
  assert.deepEqual(
    r.seen.map((s) => s.authorization),
    [null, null, null],
  );
  assert.equal(r.err.filter((l) => l.includes("read-tokens.json could not be read")).length, 1);
});

test("a token given to the client replaces the kept ones, so a token is checked on its own", async (t) => {
  const r = rig(t);
  r.keep(1, treasury, NOW);
  await r.ctx.client(false, [tokenOf(9)]).listReadTokens(treasury);
  assert.equal(r.seen[0]?.authorization, `Bearer ${tokenOf(9)}`);
});
