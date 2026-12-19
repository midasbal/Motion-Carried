import assert from "node:assert/strict";
import { test } from "node:test";
import { buildStatement, type Movement } from "@motion-carried/core";
import { UsageError } from "./args.js";
import { parseCheckpoint, treasuryAddress } from "./books.js";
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
              ? [{ id: "prop1", number: 3, label: "payroll", treasury: "GT", network: "testnet" }]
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
  assert.deepEqual(links.get("outer"), { id: "prop1", number: 3, label: "payroll" });
  assert.equal(links.has("plain"), false, "a payment the pool does not know stays outside");
  assert.deepEqual(seen.sort(), ["inner", "outer", "plain"]);
});
