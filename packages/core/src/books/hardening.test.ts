import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, Networks, nativeToScVal } from "@stellar/stellar-sdk";
import { loadFixture } from "../fixtures.js";
import { movementsOfEvent } from "./events.js";
import { foldToFit } from "./fold.js";
import { scanClassicAccount, scanTreasuryEvents } from "./read.js";
import { type ChainRecording, replayHorizon, replayRpc } from "./replay.js";
import { buildStatement } from "./statement.js";
import type { Movement } from "./types.js";

const PASS = Networks.TESTNET;
const T = "GDZST3XVCDTUJ76ZAV2HA72KYQODXXZ5PTMAPZGDHZ6CS7RO7MGG3DBM";
const S = (n: number): string =>
  `G${String(n).padStart(2, "0")}${"A".repeat(52)}`.slice(0, 56).replace(/0/g, "A");

const mv = (
  n: number,
  delta: bigint,
  ledger = 100 + n,
  asset = "native",
  who = S(1),
): Movement => ({
  id: `${String(ledger).padStart(19, "0")}-${String(n).padStart(10, "0")}`,
  source: "events",
  ledger,
  closedAt: 1_800_000_000 + ledger,
  txHash: String(n).padStart(64, "a"),
  asset,
  delta,
  kind: "transfer",
  counterparty: who,
});

test("a flood of dust is folded into one row per sender and day, with the exact count and total", () => {
  const flood: Movement[] = [];
  for (let i = 0; i < 3000; i++) flood.push(mv(i, 1n, 1000 + (i % 40), "native", S(1 + (i % 3))));
  const real = mv(9000, 5_000_000_000n, 1010, "native", S(7));
  const out = foldToFit([...flood, real], { room: 100, noiseRoom: 100_000 });
  assert.ok(out.movements.length <= 10, `folded to ${out.movements.length}`);
  assert.equal(out.droppedFrom, undefined);
  assert.ok(
    out.movements.some((m) => m.id === real.id),
    "the real payment is kept as it was",
  );
  const dust = out.movements.filter((m) => m.id !== real.id);
  assert.equal(
    dust.reduce((a, m) => a + (m.folded ?? 1), 0),
    3000,
  );
  assert.equal(
    dust.reduce((a, m) => a + m.delta, 0n),
    3000n,
  );
  // The same read folds to the same ids: reading it twice stores nothing twice.
  const again = foldToFit([...flood, real], { room: 100, noiseRoom: 100_000 });
  assert.deepEqual(again.movements.map((m) => m.id).sort(), out.movements.map((m) => m.id).sort());
});

test("when real movements exceed the room, whole ledgers are kept and the first left out is named", () => {
  const rows = [mv(1, -1_000_000_000n, 10), mv(2, -1_000_000_000n, 10), mv(3, -1_000_000_000n, 11)];
  const out = foldToFit(rows, { room: 2, noiseRoom: 100_000 });
  assert.equal(out.movements.length, 2);
  assert.equal(out.droppedFrom, 11, "half a ledger is never kept");
  assert.equal(out.dropped, 1);
  const tight = foldToFit(rows, { room: 1, noiseRoom: 100_000 });
  assert.equal(tight.movements.length, 0);
  assert.equal(tight.droppedFrom, 10);
  assert.equal(tight.dropped, 3);
});

test("a read cut short by its page budget reports only what it covered, and the next read joins up", async () => {
  const rec = loadFixture<ChainRecording & { accounts: Record<string, { label: string }> }>(
    "books-classic.json",
  ) as ChainRecording & { accounts: Record<string, { label: string; events: never[] }> };
  const hit = Object.entries(rec.accounts).find(([, v]) => v.label === "A");
  assert.ok(hit);
  const [id, acct] = hit;
  const rpc = replayRpc(acct.events, { latestLedger: 6320065, oldestLedger: 6319000 }, 2);
  const whole = await scanTreasuryEvents(rpc, id, PASS, 6319900);
  const cut = await scanTreasuryEvents(rpc, id, PASS, 6319900, { maxPages: 1 });
  assert.ok(cut.throughLedger < 6320065, "a cut read does not claim the latest ledger");
  assert.ok(cut.movements.every((m) => m.ledger <= cut.throughLedger));
  const rest = await scanTreasuryEvents(rpc, id, PASS, cut.throughLedger + 1);
  const ids = new Set([...cut.movements, ...rest.movements].map((m) => m.id));
  assert.equal(ids.size, whole.movements.length, "the two reads together are the whole read");
  assert.equal(rest.throughLedger, 6320065);
});

test("when the RPC's oldest ledger moves during a read, what fell off is a gap and the read goes on", async () => {
  const rec = loadFixture<ChainRecording & { accounts: Record<string, { label: string }> }>(
    "books-classic.json",
  ) as ChainRecording & { accounts: Record<string, { label: string; events: never[] }> };
  const hit = Object.entries(rec.accounts).find(([, v]) => v.label === "A");
  assert.ok(hit);
  const [id, acct] = hit;
  const inner = replayRpc(acct.events, { latestLedger: 6320065, oldestLedger: 6319000 });
  let first = true;
  const rpc = {
    url: inner.url,
    async call<R>(method: string, params?: unknown): Promise<R> {
      if (method === "getEvents" && first) {
        first = false;
        throw new Error("startLedger must be within the ledger range: 6319950 - 6320065");
      }
      return inner.call<R>(method, params);
    },
  };
  const scan = await scanTreasuryEvents(rpc, id, PASS, 6319900);
  assert.deepEqual(
    scan.gaps.map((g) => [g.from, g.to]),
    [[6319900, 6319949]],
  );
  assert.ok(scan.movements.every((m) => m.ledger >= 6319950));
});

const base = (over: Partial<Parameters<typeof buildStatement>[0]> = {}) =>
  buildStatement({
    network: "testnet",
    treasury: T,
    kind: "smart",
    movements: [mv(1, 1_000_000_000n, 120)],
    opening: { ledger: 99, balances: {}, kind: "creation" },
    coverage: { fromLedger: 100, throughLedger: 200, gaps: [] },
    chain: [{ asset: "native", balance: "1000000000", ledger: 150, source: "t" }],
    builtAt: 0,
    ...over,
  });

test("an opening nobody showed is never proved, even when every sum adds up", () => {
  assert.equal(base().proven, true);
  const st = base({ opening: { ledger: 99, balances: {}, kind: "unknown" } });
  assert.equal(st.proven, false);
  assert.ok(st.notes.some((n) => /opening/i.test(n)));
});

test("a token contract nobody vouched for is listed as unverified and never counted or proved", () => {
  const fake = `contract:C${"A".repeat(55)}`;
  const movements = [mv(1, 1_000_000_000n, 120), mv(2, 1n, 121, fake, S(4))];
  const st = base({ movements, verifiedTokens: new Set() });
  const a = st.assets.find((x) => x.asset === fake);
  assert.ok(a);
  assert.equal(a.proof.status, "unverified");
  assert.equal(a.dust.count, 0, "an unverified token never feeds the dust guard");
  assert.equal(st.proven, true, "the proven assets stay proven");
  assert.ok(st.notes.some((n) => /not proved|unverified/i.test(n)));
  // A vouched-for contract is proved like any other asset.
  const vouched = base({
    movements,
    verifiedTokens: new Set([fake.slice(9)]),
    chain: [
      { asset: "native", balance: "1000000000", ledger: 150, source: "t" },
      { asset: fake, balance: "1", ledger: 150, source: "t" },
    ],
  });
  assert.equal(vouched.assets.find((x) => x.asset === fake)?.proof.status, "holds");
});

test("folded dust rows count as the transfers they stand for", () => {
  const folded: Movement = { ...mv(3, 40n, 130, "native", S(2)), folded: 40 };
  const st = base({
    movements: [mv(1, 1_000_000_000n, 120), folded],
    chain: [{ asset: "native", balance: "1000000040", ledger: 150, source: "t" }],
  });
  const a = st.assets[0];
  assert.ok(a);
  assert.equal(a.dust.count, 40);
  assert.equal(a.dust.total, "40");
  assert.equal(a.proof.status, "holds");
});

test("a statement with nothing counted is not proven", () => {
  const st = base({ movements: [], chain: [] });
  assert.equal(st.proven, false);
});

test("a classic read with no budget left reads nothing and claims no ledger; with one it finishes", async () => {
  const rec = loadFixture<ChainRecording & { accounts: Record<string, { label: string }> }>(
    "books-classic.json",
  ) as ChainRecording & { accounts: Record<string, { label: string }> };
  const id = Object.entries(rec.accounts).find(([, v]) => v.label === "B")?.[0];
  assert.ok(id);
  const h = replayHorizon(rec);
  const none = await scanClassicAccount(h, id, undefined, { maxPages: 0 });
  assert.equal(none.complete, false);
  assert.equal(none.movements.length, 0);
  assert.equal(none.throughLedger, 0, "nothing read, nothing claimed");
  const all = await scanClassicAccount(h, id, undefined, { maxPages: 50 });
  assert.equal(all.complete, true);
  assert.ok(all.movements.length > 0);
});

test("a classic asset whose trustline was closed is a balance of zero, not an unread one", () => {
  const usd = "USD:GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR";
  const moves = [mv(1, 500n, 120, usd), mv(2, -500n, 130, usd)];
  const withChain = (chainComplete: boolean) =>
    base({
      kind: "classic",
      movements: moves,
      chain: [],
      chainComplete,
    });
  const closed = withChain(true).assets.find((a) => a.asset === usd);
  assert.equal(closed?.closing, "0");
  assert.equal(closed?.proof.status, "holds");
  const unread = withChain(false).assets.find((a) => a.asset === usd);
  assert.notEqual(
    unread?.proof.status,
    "holds",
    "without the full list, a missing balance proves nothing",
  );
});

test("a Stellar Asset Contract mint and clawback are read in the shape the testnet emitted", () => {
  // Recorded on testnet 2026-12-19: mint topics [mint, to, "CODE:ISSUER"], clawback topics
  // [clawback, from, "CODE:ISSUER"], the amount as an i128 value (no admin topic).
  const issuer = "GBW7TTGPD247GXBERWASOS4PTYQYGA7SBLEZUCSILJI25I7AHG2XUQ7B";
  const treasury = "CCZ2XCUD5ELDAHVLWAJLX3X6GLYWOCC45BXVB26BMINGJPED2EFSLIPP";
  const sac = "CBSSYSEMNZR4GTAGQXJGYVH4DS63P3QFADKPR572R4G3YZLW5NWNRGSL";
  const ev = (name: string, amount: bigint, id: string) => ({
    ledger: 6321867,
    ledgerClosedAt: "2026-12-19T10:00:00Z",
    contractId: sac,
    id,
    txHash: "e".repeat(64),
    topic: [
      nativeToScVal(name, { type: "symbol" }).toXDR("base64"),
      new Address(treasury).toScVal().toXDR("base64"),
      nativeToScVal(`TSTB19:${issuer}`, { type: "string" }).toXDR("base64"),
    ],
    value: nativeToScVal(amount, { type: "i128" }).toXDR("base64"),
  });
  const asset = `TSTB19:${issuer}`;
  const mint = movementsOfEvent(
    ev("mint", 500000000n, "0000000000000000001-0000000001"),
    treasury,
    "Test SDF Network ; September 2015",
  );
  const claw = movementsOfEvent(
    ev("clawback", 200000000n, "0000000000000000002-0000000001"),
    treasury,
    "Test SDF Network ; September 2015",
  );
  assert.deepEqual(
    mint.map((m) => [m.kind, m.asset, m.delta]),
    [["mint", asset, 500000000n]],
  );
  assert.deepEqual(
    claw.map((m) => [m.kind, m.asset, m.delta]),
    [["clawback", asset, -200000000n]],
  );
});

test("events past the ledger a complete read covers are left for the next read, so a folded row is never built from half of its transfers", async () => {
  const rec = loadFixture<ChainRecording & { accounts: Record<string, { label: string }> }>(
    "books-classic.json",
  ) as ChainRecording & { accounts: Record<string, { label: string; events: never[] }> };
  const hit = Object.entries(rec.accounts).find(([, v]) => v.label === "A");
  assert.ok(hit);
  const [id, acct] = hit;
  const inner = replayRpc(acct.events, { latestLedger: 6320065, oldestLedger: 6319000 });
  const whole = await scanTreasuryEvents(inner, id, PASS, 6319900);
  const ledgers = [...new Set(whole.movements.map((m) => m.ledger))].sort((a, b) => a - b);
  assert.ok(ledgers.length >= 2, "the recording has movements on two ledgers at least");
  const covered = ledgers[0] as number;
  // The node reports that it has reached an earlier ledger than the events it then returns: the
  // chain moved on between the first page and the last.
  const rpc = {
    url: inner.url,
    async call<R>(method: string, params?: unknown): Promise<R> {
      const out = await inner.call<R>(method, params);
      if (method === "getEvents") {
        return { ...(out as object), latestLedger: covered } as R;
      }
      return out;
    },
  };
  const scan = await scanTreasuryEvents(rpc, id, PASS, 6319900);
  assert.ok(scan.movements.length > 0);
  assert.ok(
    scan.movements.every((m) => m.ledger <= scan.throughLedger),
    `a movement lies past ledger ${scan.throughLedger}: ${scan.movements.map((m) => m.ledger).join(",")}`,
  );
});
