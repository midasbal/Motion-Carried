import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type Horizon, Keypair, NetworkError, NotFoundError } from "@stellar/stellar-sdk";
import { makeContext } from "../context.js";
import type { Io } from "../io.js";
import { MINIMUM_COST, saveKey, scanKeys } from "../keystore.js";
import { keyNew } from "./key.js";

function session(): { io: Io; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      out: (t) => void out.push(t),
      err: (t) => void err.push(t),
      terminal: undefined,
      stdinLine: async () => "a passphrase long enough",
    },
  };
}

/** Horizon as it answers: the account, its own 404 (no such account), or a failure that says nothing about the account. */
const horizon = (exists: boolean | "fails"): Horizon.Server =>
  ({
    loadAccount: async () => {
      if (exists === "fails") throw new NetworkError("Internal Server Error", { status: 500 });
      if (!exists) throw new NotFoundError("Not Found", { status: 404 });
      return {};
    },
  }) as unknown as Horizon.Server;

async function inKeystore(
  fn: (dir: string, faucet: string[]) => Promise<void>,
  answers: number[],
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "carried-key-"));
  const asked: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    asked.push(url);
    return new Response("{}", { status: answers.shift() ?? 200 });
  }) as typeof fetch;
  try {
    await fn(dir, asked);
  } finally {
    globalThis.fetch = real;
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A key made at the lowest cost the keystore accepts, so the test does not wait for a full-cost seal. */
const saved = (dir: string, name: string): Promise<unknown> =>
  saveKey(dir, name, Keypair.random(), "a passphrase long enough", 1_800_000_000, {
    cost: MINIMUM_COST,
  });

const options = (dir: string, over: Record<string, unknown> = {}) => ({
  positionals: ["alice"],
  options: { "keys-dir": dir, "passphrase-stdin": true, fund: true, ...over },
});

test("a faucet that fails once leaves the saved key, names the command that funds it, and the rerun funds that key", async () => {
  await inKeystore(
    async (dir, asked) => {
      const first = session();
      const ctx = makeContext({}, first.io, {}, { horizon: () => horizon(false) });
      await assert.rejects(
        () => keyNew.run(options(dir) as never, ctx),
        (e: Error) =>
          /Key "alice" is saved \(G[A-Z0-9]{55}\) but is not funded/.test(e.message) &&
          /Run the same command again to fund it: carried key new alice --fund$/.test(e.message),
      );
      const [saved] = scanKeys(dir).keys;
      assert.equal(saved?.name, "alice");
      assert.equal(asked.length, 1);

      const second = session();
      const again = makeContext({ json: true }, second.io, {}, { horizon: () => horizon(false) });
      assert.equal(await keyNew.run(options(dir) as never, again), 0);
      assert.equal(scanKeys(dir).keys.length, 1, "no second key was made");
      assert.equal(asked.length, 2);
      assert.ok(asked[1]?.endsWith(`addr=${saved?.publicKey}`), "the same address was funded");
      assert.deepEqual(JSON.parse(second.out.join("")), {
        name: "alice",
        publicKey: saved?.publicKey,
        funded: true,
      });
    },
    [400],
  );
});

test("a Horizon that fails is not an account that is missing: the faucet is not asked and the failure is told", async () => {
  await inKeystore(async (dir, asked) => {
    await saved(dir, "alice");
    const s = session();
    const rpc = { getAccount: async () => Promise.reject(new Error("RPC is down")) };
    const ctx = makeContext(
      {},
      s.io,
      {},
      { horizon: () => horizon("fails"), rpc: () => rpc as never },
    );
    await assert.rejects(
      () => keyNew.run(options(dir) as never, ctx),
      /could not be read, and it is not taken as missing/,
    );
    assert.equal(asked.length, 0, "the faucet was asked for an account whose state was unknown");
  }, []);
});

test("a rerun on a key that is funded already says so and does not ask the faucet", async () => {
  await inKeystore(async (dir, asked) => {
    await saved(dir, "alice");
    const again = session();
    const funded = makeContext({}, again.io, {}, { horizon: () => horizon(true) });
    assert.equal(await keyNew.run(options(dir) as never, funded), 0);
    assert.match(again.out.join(""), /already funded/);
    assert.equal(asked.length, 0);
  }, []);
});

test("without --fund an existing name is still refused, and mainnet is refused before a key is written", async () => {
  await inKeystore(async (dir) => {
    await saved(dir, "alice");
    const s = session();
    const ctx = makeContext({}, s.io, {}, { horizon: () => horizon(false) });
    await assert.rejects(
      () => keyNew.run(options(dir, { fund: false }) as never, ctx),
      /already exists/,
    );
    const main = makeContext({ network: "mainnet" }, s.io, {}, {});
    await assert.rejects(
      () =>
        keyNew.run(
          { positionals: ["bob"], options: { "keys-dir": dir, fund: true } } as never,
          main,
        ),
      /test network|mainnet/i,
    );
    assert.deepEqual(
      scanKeys(dir).keys.map((k) => k.name),
      ["alice"],
    );
  }, []);
});
