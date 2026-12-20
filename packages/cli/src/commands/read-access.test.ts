import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  PoolError,
  type ReadTokenInfo,
  readAccessMessage,
  readTokenTarget,
  signMessage,
} from "@motion-carried/core";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { UsageError } from "../args.js";
import { makeContext } from "../context.js";
import type { Io } from "../io.js";
import { loadReadTokens, poolKey, readTokensFor } from "../read-tokens.js";
import type { Command } from "./command.js";
import {
  readTokenIssue,
  readTokenList,
  readTokenRevoke,
  readTokenSave,
  treasuryPrivateOff,
  treasuryPrivateOn,
} from "./read-access.js";

const NOW = 1_800_000_000;
const POOL = "http://pool.test";
const treasury = StrKey.encodeContract(Buffer.alloc(32, 9));
const signer = Keypair.random();

const ID = "0123456789abcdef";
const TOKEN = `mcr_${ID}_${"5".repeat(64)}`;
const info = (over: Partial<ReadTokenInfo> = {}): ReadTokenInfo => ({
  id: ID,
  kind: "bearer",
  issuer: signer.publicKey(),
  issuedAt: NOW,
  expiresAt: NOW + 30 * 86400,
  ...over,
});

interface Rig {
  readonly out: string[];
  readonly err: string[];
  readonly dir: string;
  readonly calls: { method: string; args: unknown[] }[];
  /** The n-th call the command made to the pool. */
  call(n: number): { method: string; args: unknown[] };
  readonly tokensSeen: (readonly string[] | undefined)[];
  run(c: Command, positionals: string[], options?: Record<string, unknown>): Promise<number>;
}

/** A fake pool client, a temporary state directory, and the lines a command printed. */
function rig(
  t: { after: (f: () => void) => void },
  pool: {
    issue?: () => { token: string; info: ReadTokenInfo };
    list?: () => ReadTokenInfo[];
    fail?: PoolError;
  } = {},
  stdin: string[] = [signer.secret()],
): Rig {
  const dir = mkdtempSync(join(tmpdir(), "carried-read-access-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out: string[] = [];
  const err: string[] = [];
  const calls: Rig["calls"] = [];
  const tokensSeen: Rig["tokensSeen"] = [];
  const lines = [...stdin];
  const io: Io = {
    out: (x) => void out.push(x),
    err: (x) => void err.push(x),
    terminal: undefined,
    stdinLine: async () => lines.shift() ?? "",
  };
  const fake =
    (name: string, result?: () => unknown) =>
    async (...args: unknown[]) => {
      calls.push({ method: name, args });
      if (pool.fail) throw pool.fail;
      return result?.();
    };
  const client = {
    setPrivateReads: fake("setPrivateReads"),
    issueReadToken: fake("issueReadToken", pool.issue ?? (() => ({ token: TOKEN, info: info() }))),
    listReadTokens: fake("listReadTokens", () => ({ items: pool.list?.() ?? [] })),
    revokeReadToken: fake("revokeReadToken"),
  };
  return {
    out,
    err,
    dir,
    calls,
    tokensSeen,
    call: (n) => {
      const c = calls[n];
      if (!c) throw new Error(`the command made no call number ${n}`);
      return c;
    },
    run: (c, positionals, options = {}) => {
      const ctx = makeContext(
        { pool: POOL },
        io,
        { CARRIED_STATE_DIR: dir },
        {
          now: () => NOW,
          client: (_check, tokens) => {
            tokensSeen.push(tokens);
            return client as never;
          },
        },
      );
      return c.run(
        { positionals, options: { "key-stdin": true, yes: true, ...options } } as never,
        ctx,
      );
    },
  };
}

const scope = { pool: poolKey(POOL), network: "testnet", treasury };

test("private on is signed over the message the pool checks", async (t) => {
  const r = rig(t);
  assert.equal(await r.run(treasuryPrivateOn, [treasury]), 0);
  const [to, on, body] = r.call(0).args as [string, boolean, { at: number; proof: unknown }];
  assert.deepEqual([r.call(0).method, to, on, body.at], ["setPrivateReads", treasury, true, NOW]);
  assert.deepEqual(
    body.proof,
    signMessage(
      readAccessMessage("on", { network: "testnet", treasury, target: "none", at: NOW }),
      signer,
    ),
  );
});

test("private off is signed, and forgets the tokens this machine holds for the treasury", async (t) => {
  const r = rig(t, {}, [signer.secret(), signer.secret()]);
  await r.run(readTokenIssue, [treasury]);
  assert.equal(readTokensFor(r.dir, scope, NOW).length, 1);
  assert.equal(await r.run(treasuryPrivateOff, [treasury]), 0);
  const [to, on, body] = r.call(1).args as [string, boolean, { proof: unknown }];
  assert.deepEqual([to, on], [treasury, false]);
  assert.deepEqual(
    body.proof,
    signMessage(
      readAccessMessage("off", { network: "testnet", treasury, target: "none", at: NOW }),
      signer,
    ),
  );
  assert.equal(readTokensFor(r.dir, scope, NOW).length, 0);
  assert.match(r.out.join(""), /Private reads are off.*revoked and forgotten on this machine/);
});

test("issuing a bearer token signs the kind and the life, keeps the token in a 600 file and prints it once", async (t) => {
  const r = rig(t);
  assert.equal(await r.run(readTokenIssue, [treasury], { days: 7 }), 0);
  const body = r.call(0).args[1] as { kind: string; lifetimeSeconds: number; proof: unknown };
  assert.equal(body.kind, "bearer");
  assert.equal(body.lifetimeSeconds, 7 * 86400);
  assert.deepEqual(
    body.proof,
    signMessage(
      readAccessMessage("issue", {
        network: "testnet",
        treasury,
        target: readTokenTarget("bearer", 7 * 86400),
        at: NOW,
      }),
      signer,
    ),
  );
  assert.equal(r.out.join("").split(TOKEN).length - 1, 1, "the token is printed once");
  assert.ok(!r.err.join("").includes(TOKEN));
  const file = join(r.dir, "read-tokens.json");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(
    loadReadTokens(r.dir).map((x) => [x.token, x.id, x.issuer, x.treasury]),
    [[TOKEN, ID, signer.publicKey(), treasury]],
  );
  // The default life is thirty days, and more than the cap is refused before anything is signed.
  const d = rig(t);
  await d.run(readTokenIssue, [treasury]);
  assert.equal((d.call(0).args[1] as { lifetimeSeconds: number }).lifetimeSeconds, 30 * 86400);
  for (const days of [0, 91, 1.5]) {
    const bad = rig(t);
    await assert.rejects(bad.run(readTokenIssue, [treasury], { days }), UsageError);
    assert.equal(bad.calls.length, 0);
  }
});

test("a feed token prints the feed URL once and is not kept", async (t) => {
  const FEED = `mcf_${ID}_${"6".repeat(64)}`;
  const r = rig(t, { issue: () => ({ token: FEED, info: info({ kind: "feed" }) }) });
  assert.equal(await r.run(readTokenIssue, [treasury], { feed: true }), 0);
  assert.equal((r.call(0).args[1] as { kind: string }).kind, "feed");
  const url = `${POOL}/v1/treasuries/${treasury}/feed.atom?token=${FEED}`;
  assert.equal(r.out.join("").split(url).length - 1, 1);
  assert.ok(!existsSync(join(r.dir, "read-tokens.json")));
});

test("save checks the token with the pool alone before it keeps anything, and refuses a feed token or a stranger", async (t) => {
  const ok = rig(t, { list: () => [info()] }, [TOKEN]);
  assert.equal(
    await ok.run(readTokenSave, [treasury], { "token-stdin": true, "key-stdin": false }),
    0,
  );
  assert.deepEqual(ok.tokensSeen, [[TOKEN]]);
  assert.deepEqual(
    readTokensFor(ok.dir, scope, NOW).map((x) => [x.token, x.issuer, x.expiresAt]),
    [[TOKEN, signer.publicKey(), NOW + 30 * 86400]],
  );
  assert.ok(!ok.out.join("").includes(TOKEN));

  const unknown = rig(t, { list: () => [] }, [TOKEN]);
  await assert.rejects(
    unknown.run(readTokenSave, [treasury], { "token-stdin": true, "key-stdin": false }),
    /does not accept this token/,
  );
  const refused = rig(t, { fail: new PoolError("not_found", "No such treasury.") }, [TOKEN]);
  await assert.rejects(
    refused.run(readTokenSave, [treasury], { "token-stdin": true, "key-stdin": false }),
    /does not accept this token/,
  );
  const down = rig(t, { fail: new PoolError("chain_unavailable", "The pool is down.") }, [TOKEN]);
  await assert.rejects(
    down.run(readTokenSave, [treasury], { "token-stdin": true, "key-stdin": false }),
    /pool is down/,
  );
  for (const [text, why] of [
    [`mcf_${ID}_${"6".repeat(64)}`, /feed token/],
    ["not-a-token", /not a read token/],
  ] as const) {
    const bad = rig(t, { list: () => [info()] }, [text]);
    await assert.rejects(
      bad.run(readTokenSave, [treasury], { "token-stdin": true, "key-stdin": false }),
      why,
    );
    assert.equal(bad.calls.length, 0);
    assert.ok(!existsSync(join(bad.dir, "read-tokens.json")));
  }
  // Without a terminal and without --token-stdin there is nothing to read the token from.
  const none = rig(t, {}, []);
  await assert.rejects(
    none.run(readTokenSave, [treasury], { "key-stdin": false }),
    /no terminal to ask the token on/,
  );
});

test("list shows ids, issuers and state and never a secret; revoke signs the id and forgets the copy", async (t) => {
  const r = rig(
    t,
    {
      list: () => [
        info(),
        info({ id: "f".repeat(16), revokedAt: NOW - 5 }),
        info({ id: "e".repeat(16), expiresAt: NOW - 1 }),
      ],
    },
    [signer.secret(), signer.secret()],
  );
  await r.run(readTokenIssue, [treasury]);
  r.out.length = 0;
  assert.equal(await r.run(readTokenList, [treasury], { "key-stdin": false }), 0);
  const text = r.out.join("");
  assert.match(
    text,
    new RegExp(`${ID}  bearer .*issued by ${signer.publicKey()}  \\(kept on this machine\\)`),
  );
  assert.match(text, /revoked/);
  assert.match(text, /expired/);
  assert.ok(!text.includes("5".repeat(64)));

  assert.equal(await r.run(readTokenRevoke, [treasury, ID]), 0);
  const call = r.call(r.calls.length - 1);
  assert.deepEqual([call.method, call.args[1]], ["revokeReadToken", ID]);
  assert.deepEqual(
    (call.args[2] as { proof: unknown }).proof,
    signMessage(
      readAccessMessage("revoke", { network: "testnet", treasury, target: ID, at: NOW }),
      signer,
    ),
  );
  assert.equal(readTokensFor(r.dir, scope, NOW).length, 0);
  await assert.rejects(r.run(readTokenRevoke, [treasury, "xyz"]), /16 hex characters/);
});

test("none of these signs on mainnet", async (t) => {
  const r = rig(t);
  const ctx = makeContext(
    { pool: POOL, network: "mainnet" },
    { out() {}, err() {}, terminal: undefined, stdinLine: async () => signer.secret() },
    { CARRIED_STATE_DIR: r.dir },
  );
  for (const c of [treasuryPrivateOn, treasuryPrivateOff, readTokenIssue]) {
    await assert.rejects(
      c.run({ positionals: [treasury], options: { "key-stdin": true, yes: true } } as never, ctx),
      /disabled on mainnet/,
    );
  }
  await assert.rejects(
    readTokenRevoke.run(
      { positionals: [treasury, ID], options: { "key-stdin": true, yes: true } } as never,
      ctx,
    ),
    /disabled on mainnet/,
  );
});
