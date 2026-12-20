import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import {
  buildStatement,
  type ChainRecording,
  type Movement,
  movementToJson,
  replayHorizon,
  scanClassicAccount,
} from "@motion-carried/core";
import { loadFixture } from "@motion-carried/core/fixtures";
import { UsageError } from "./args.js";
import { booksEnv, loadBooks, parseCheckpoint } from "./books.js";
import { treasuryAddress } from "./commands/shared.js";
import type { Ctx } from "./context.js";
import { overview } from "./help.js";
import { renderStatement } from "./render-books.js";

const T = "GDZST3XVCDTUJ76ZAV2HA72KYQODXXZ5PTMAPZGDHZ6CS7RO7MGG3DBM";
const S = "GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR";

test("a checkpoint is a ledger and whole base-unit balances; anything else is refused with the format", () => {
  const ok = parseCheckpoint({ ledger: 100, balances: { native: "250000000" } });
  assert.equal(ok.kind, "stated");
  assert.equal(ok.balances.native, "250000000");
  for (const bad of [
    null,
    { ledger: 0, balances: {} },
    { ledger: 5 },
    { ledger: 5, balances: { native: "1.5" } },
    { ledger: 5, balances: { native: 100 } },
    { ledger: 5, balances: { native: "-1" } },
  ]) {
    assert.throws(() => parseCheckpoint(bad), UsageError);
  }
});

test("a treasury address must be a G or C address", () => {
  assert.equal(treasuryAddress(T), T);
  assert.throws(() => treasuryAddress("nope"), UsageError);
  assert.throws(() => treasuryAddress(undefined), UsageError);
});

test("the statement reads in words: proven or not first, then each asset, dust and what is not covered", () => {
  const mv = (n: number, delta: bigint, kind: Movement["kind"] = "transfer"): Movement => ({
    id: `${String(n).padStart(19, "0")}-0000000001`,
    source: "effects",
    ledger: 100 + n,
    closedAt: 1_800_000_000,
    txHash: `${String(n).padStart(64, "d")}`,
    asset: "native",
    delta,
    kind,
    counterparty: S,
  });
  const st = buildStatement({
    network: "testnet",
    treasury: T,
    kind: "classic",
    movements: [mv(1, 100_000_000n), mv(2, 1n), mv(3, -30_000_000n)],
    opening: { ledger: 0, balances: {}, kind: "creation" },
    coverage: { fromLedger: 1, throughLedger: 200, gaps: [{ from: 1, to: 2, reason: "test gap" }] },
    chain: [{ asset: "native", balance: "70000001", ledger: 200, source: "test" }],
    builtAt: 0,
  });
  const text = renderStatement(st, "all");
  assert.match(text, /NOT PROVEN/);
  assert.match(text, /dust: 1 incoming transfer/);
  assert.match(text, /\[dust\]/);
  assert.match(text, /Not covered:\n {2}ledgers 1 to 2 \(test gap\)/);
  assert.doesNotMatch(text, /\u2014|\u2013/);
  const last = renderStatement(st, 1);
  assert.match(last, /the last 1 of 3 movements/);
});

test("an account that issues an asset says its PROVEN line leaves that asset out", () => {
  const usd = `USD:${T}`;
  const mv = (n: number, asset: string, delta: bigint): Movement => ({
    id: `${String(n).padStart(19, "0")}-0000000001`,
    source: "effects",
    ledger: 100 + n,
    closedAt: 1_800_000_000,
    txHash: String(n).padStart(64, "e"),
    asset,
    delta,
    kind: "transfer",
    counterparty: S,
  });
  const st = buildStatement({
    network: "testnet",
    treasury: T,
    kind: "classic",
    movements: [mv(1, "native", 100_000_000n), mv(2, usd, -500_000_000n)],
    opening: { ledger: 0, balances: {}, kind: "creation" },
    coverage: { fromLedger: 1, throughLedger: 200, gaps: [] },
    chain: [{ asset: "native", balance: "100000000", ledger: 200, source: "test" }],
    builtAt: 0,
  });
  assert.equal(st.proven, true);
  assert.match(renderStatement(st, "all"), /PROVEN: .*except an asset this account issues/);
  const plain = buildStatement({
    network: "testnet",
    treasury: T,
    kind: "classic",
    movements: [mv(1, "native", 100_000_000n)],
    opening: { ledger: 0, balances: {}, kind: "creation" },
    coverage: { fromLedger: 1, throughLedger: 200, gaps: [] },
    chain: [{ asset: "native", balance: "100000000", ledger: 200, source: "test" }],
    builtAt: 0,
  });
  assert.doesNotMatch(renderStatement(plain, "all"), /except an asset/);
});

test("help lists the books commands in their own group", () => {
  const text = overview("test");
  for (const c of ["books", "books export", "audit pack", "audit verify", "treasury register"]) {
    assert.match(text, new RegExp(`\\n  ${c.replace(" ", " +")}`), c);
  }
});

test("a classic payout sent inside a fee-bump is linked to its proposal through the inner transaction's hash", async () => {
  const { linkProposals } = await import("./books.js");
  const seen: string[] = [];
  const ctx = {
    offline: false,
    client: () => ({
      byTransaction: async (hash: string) => {
        seen.push(hash);
        return {
          items:
            hash === "inner"
              ? [{ id: "prop1", number: 3, treasury: "GT", network: "testnet" }]
              : [],
        };
      },
    }),
    horizon: () => ({
      transactions: () => ({
        transaction: (hash: string) => ({
          call: async () => (hash === "outer" ? { inner_transaction: { hash: "inner" } } : {}),
        }),
      }),
    }),
  } as never;
  const st = {
    treasury: "GT",
    network: "testnet",
    kind: "classic",
    assets: [
      {
        lines: [
          { movement: { delta: "-50", kind: "payment", txHash: "outer" } },
          { movement: { delta: "-20", kind: "payment", txHash: "plain" } },
        ],
      },
    ],
  } as never;
  const { links, lookedUp } = await linkProposals(ctx, st, true);
  assert.equal(lookedUp, true);
  assert.deepEqual(links.get("outer"), { id: "prop1", number: 3 });
  assert.equal(links.has("plain"), false, "a payment the pool does not know stays outside");
  assert.deepEqual(seen.sort(), ["inner", "outer", "plain"]);
});

// ---------------------------------------------------------------- reading the chain from here

/** A Horizon over HTTP that answers from a recording, so the real client code is what reads it. */
async function horizonServer(rec: ChainRecording): Promise<{ url: string; stop: () => void }> {
  const replay = replayHorizon(rec);
  const server = createServer((req, res) => {
    replay
      .get(req.url ?? "/")
      .then((body) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      })
      .catch(() => {
        res.writeHead(404, { "content-type": "application/json" });
        res.end("{}");
      });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, stop: () => server.close() };
}

const recorded = loadFixture<ChainRecording & { accounts: Record<string, { label: string }> }>(
  "books-classic.json",
) as ChainRecording & { accounts: Record<string, { label: string }> };
const accountB = Object.entries(recorded.accounts).find(([, v]) => v.label === "B")?.[0] ?? "";

const TESTNET_LIKE = {
  name: "testnet",
  passphrase: "Test SDF Network ; September 2015",
  horizonUrl: "http://127.0.0.1:1",
};

const readCtx = (url: string, over: Record<string, unknown> = {}): Ctx =>
  ({
    offline: false,
    json: true,
    now: () => 1_800_000_000,
    io: { err: () => {}, out: () => {} },
    network: {
      name: "mainnet",
      passphrase: "Public Global Stellar Network ; September 2015",
      horizonUrl: url,
    },
    ...over,
  }) as unknown as Ctx;

/** A JSON-RPC endpoint that says which network it serves and counts what it was asked. */
async function rpcServing(
  passphrase: string,
): Promise<{ url: string; asked: string[]; stop: () => void }> {
  const asked: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      asked.push((JSON.parse(body) as { method: string }).method);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { passphrase } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, asked, stop: () => server.close() };
}

test("an --rpc that serves another network than the one in use is refused before anything is read through it", async () => {
  const testnet = await rpcServing("Test SDF Network ; September 2015");
  try {
    await assert.rejects(
      booksEnv(readCtx("http://127.0.0.1:1"), { rpc: testnet.url }),
      /serves "Test SDF Network ; September 2015", not the mainnet/,
    );
    assert.deepEqual(testnet.asked, ["getNetwork"]);
    const env = await booksEnv(readCtx("http://127.0.0.1:1", { network: { ...TESTNET_LIKE } }), {
      rpc: testnet.url,
    });
    assert.equal(env.rpc?.url, testnet.url);
  } finally {
    testnet.stop();
  }
  const none = await booksEnv(readCtx("http://127.0.0.1:1"), {});
  assert.equal(none.rpc, undefined, "with no --rpc nothing is asked");
});

test("a mainnet account is read from the chain alone, proves, and says nothing about a pool nobody asked", async () => {
  const server = await horizonServer(recorded);
  try {
    const out = await loadBooks(readCtx(server.url), accountB, { "no-approvers": true });
    assert.equal(out.statement.proven, true, out.statement.notes.join("\n"));
    assert.ok(out.source.startsWith("the chain directly"));
    assert.ok(
      out.statement.notes.every((n) => !/pool could not be asked/.test(n)),
      "no pool was meant to be asked on mainnet",
    );
    assert.equal(out.status, undefined);
  } finally {
    server.stop();
  }
});

test("a time limit that is not above zero is refused before anything is read", async () => {
  await assert.rejects(
    loadBooks(readCtx("http://127.0.0.1:1"), accountB, { timeout: 0 }),
    (e: unknown) => e instanceof UsageError && /--timeout/.test(e.message),
  );
});

/** A pool that answers with what it stored for one classic account, claiming what it is told to. */
async function poolCtx(url: string, account: string, claims: { atCreation: boolean }) {
  const scan = await scanClassicAccount(replayHorizon(recorded), account);
  const status = {
    network: "testnet",
    treasury: account,
    kind: "classic",
    fromLedger: 0,
    atCreation: claims.atCreation,
    registeredAt: 1,
    throughLedger: scan.throughLedger,
    movements: scan.movements.length,
    gaps: scan.gaps,
    unknownEffects: [],
    startsAtCreation: claims.atCreation,
    lastSyncAt: 1,
    crossChecks: [],
    authority: scan.authority,
    version: 1,
    serverTime: 1,
  };
  return readCtx(url, {
    network: {
      name: "testnet",
      passphrase: "Test SDF Network ; September 2015",
      horizonUrl: url,
    },
    poolUrl: () => "https://pool.example",
    client: () => ({
      bookStatus: async () => status,
      movements: async () => scan.movements.map(movementToJson),
      byTransaction: async () => ({ items: [] }),
      list: async () => ({ items: [] }),
    }),
  });
}

test("in pool mode a classic account's opening is checked against its first effect here, not taken from the pool", async () => {
  const server = await horizonServer(recorded);
  try {
    const honest = await loadBooks(
      await poolCtx(server.url, accountB, { atCreation: true }),
      accountB,
      {
        "no-approvers": true,
      },
    );
    assert.equal(honest.statement.opening.kind, "creation");
    assert.equal(honest.statement.proven, true, honest.statement.notes.join("\n"));
    assert.ok(honest.statement.notes.some((n) => /pool supplied the movements/.test(n)));
  } finally {
    server.stop();
  }
});

test("a pool that says an account opens at its creation when Horizon's first effect is something else is not believed", async () => {
  // An account whose history does not begin with its creation: the busiest one in the recording
  // after its first effect is removed.
  const original = recorded.accounts[accountB];
  assert.ok(original);
  const cut: ChainRecording = {
    ...recorded,
    accounts: {
      ...recorded.accounts,
      [accountB]: {
        ...original,
        effects: original.effects.filter((e) => e.type !== "account_created"),
      },
    },
  };
  const server = await horizonServer(cut);
  try {
    const out = await loadBooks(
      await poolCtx(server.url, accountB, { atCreation: true }),
      accountB,
      {
        "no-approvers": true,
      },
    );
    assert.equal(out.statement.opening.kind, "unknown");
    assert.equal(out.statement.proven, false);
    assert.ok(
      out.statement.notes.some((n) => /first effect on Horizon is not the creation/.test(n)),
    );
  } finally {
    server.stop();
  }
});
