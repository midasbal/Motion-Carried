import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, Asset, Networks, nativeToScVal } from "@stellar/stellar-sdk";
import { loadFixture } from "../fixtures.js";
import { dustOnlySenders } from "./dust.js";
import type { RpcEvent } from "./events.js";
import { movementsOfEvent } from "./events.js";
import { readClassicBalances, scanClassicAccount, scanTreasuryEvents } from "./read.js";
import { type ChainRecording, replayHorizon, replayRpc } from "./replay.js";
import { buildStatement, type ChainBalance, proveAsset } from "./statement.js";
import type { Movement } from "./types.js";

const PASS = Networks.TESTNET;
const rec = loadFixture<ChainRecording & { accounts: Record<string, { label: string }> }>(
  "books-classic.json",
) as ChainRecording & { accounts: Record<string, { label: string }> };
const idOf = (label: string): string => {
  const hit = Object.entries(rec.accounts).find(([, v]) => v.label === label);
  if (!hit) throw new Error(`no ${label}`);
  return hit[0];
};
const ZERO = { ledger: 0, balances: {}, kind: "creation" } as const;

async function classicStatement(label: string, edit?: (m: Movement[]) => Movement[]) {
  const h = replayHorizon(rec);
  const id = idOf(label);
  const bal = await readClassicBalances(h, id);
  const scan = await scanClassicAccount(h, id);
  return {
    scan,
    statement: buildStatement({
      network: "testnet",
      treasury: id,
      kind: "classic",
      movements: edit ? edit(scan.movements) : scan.movements,
      opening: ZERO,
      coverage: { fromLedger: 1, throughLedger: scan.throughLedger, gaps: scan.gaps },
      chain: bal.balances,
      builtAt: 0,
    }),
  };
}

test("a classic account's effects and fees add up to what Horizon reports, for every kind of change recorded", async () => {
  // A paid, sold and sponsored; B owned an offer that others filled, claimed a balance and received a merge;
  // C2 deposited into and withdrew from a liquidity pool and was bumped; PAYER paid fees for someone else.
  for (const label of ["A", "B", "C2", "PAYER"]) {
    const { statement, scan } = await classicStatement(label);
    assert.deepEqual(scan.unknownEffects, [], label);
    assert.equal(
      statement.proven,
      true,
      `${label}: ${JSON.stringify(statement.assets.map((a) => a.proof.text))}`,
    );
    for (const a of statement.assets) assert.equal(a.proof.status, "holds", `${label} ${a.asset}`);
  }
});

test("the account that issues an asset holds none of it, and says so instead of failing a proof", async () => {
  const { statement } = await classicStatement("ISS");
  const usd = statement.assets.find((a) => a.asset.startsWith("USD:"));
  assert.equal(usd?.proof.status, "issuer");
  assert.match(usd?.proof.text ?? "", /issues USD/);
  assert.equal(statement.proven, true);
});

test("a movement that is missing breaks the proof and the difference is shown", async () => {
  const { statement } = await classicStatement("B", (ms) => {
    const victim = ms.find((m) => m.kind === "trade" && m.asset === "native");
    return ms.filter((m) => m !== victim);
  });
  assert.equal(statement.proven, false);
  const native = statement.assets.find((a) => a.asset === "native");
  assert.equal(native?.proof.status, "mismatch");
  assert.notEqual(native?.proof.difference, "0");
  assert.match(native?.proof.text ?? "", /Some movement is missing, extra or misread/);
});

test("trades are read from the offer owner's side, and not twice for a path payment's source", async () => {
  const { scan } = await classicStatement("A");
  const trades = scan.movements.filter((m) => m.kind === "trade");
  // A's crossing offer is a trade; A's path payment is counted by its debit and not again by its trade effects.
  assert.equal(trades.length, 2);
  const path = scan.movements.filter((m) => m.asset === "native" && m.delta === -200_000_000n);
  assert.equal(path.length, 1);
});

test("the effects and the contract events of the same account agree transaction by transaction", async () => {
  for (const label of ["A", "B", "C2", "PAYER"]) {
    const id = idOf(label);
    const acct = rec.accounts[id];
    assert.ok(acct);
    const { scan } = await classicStatement(label);
    const events = acct.events.flatMap((e) => movementsOfEvent(e, id, PASS));
    const total = (ms: readonly Movement[]): Map<string, bigint> => {
      const out = new Map<string, bigint>();
      for (const m of ms) {
        if (m.ledger < 6319900 || m.asset.startsWith("pool:")) continue;
        const k = `${m.txHash} ${m.asset}`;
        out.set(k, (out.get(k) ?? 0n) + m.delta);
      }
      for (const [k, v] of out) if (v === 0n) out.delete(k);
      return out;
    };
    const a = total(scan.movements);
    const b = total(events);
    assert.deepEqual([...a].sort(), [...b].sort(), label);
  }
});

test("a gap in the retention window is reported with its exact ledgers and never filled in", async () => {
  const id = idOf("A");
  const acct = rec.accounts[id];
  assert.ok(acct);
  const rpc = replayRpc(acct.events, { latestLedger: 6320065, oldestLedger: 6319920 });
  const scan = await scanTreasuryEvents(rpc, id, PASS, 6319900);
  assert.deepEqual(
    scan.gaps.map((g) => [g.from, g.to]),
    [[6319900, 6319919]],
  );
  assert.equal(scan.throughLedger, 6320065);
  const statement = buildStatement({
    network: "testnet",
    treasury: id,
    kind: "smart",
    movements: scan.movements,
    opening: { ledger: 6319899, balances: {}, kind: "creation" },
    coverage: { fromLedger: 6319900, throughLedger: scan.throughLedger, gaps: scan.gaps },
    chain: [{ asset: "native", balance: "0", ledger: 6320065, source: "test" }],
    builtAt: 0,
  });
  assert.equal(statement.proven, false);
  assert.match(statement.assets[0]?.proof.text ?? "", /ledgers 6319900 to 6319919/);
  assert.ok(statement.notes.some((n) => n.includes("6319900 to 6319919")));
});

test("a scan that starts inside the window has no gap and follows the cursor to the end", async () => {
  const id = idOf("A");
  const acct = rec.accounts[id];
  assert.ok(acct);
  const rpc = replayRpc(acct.events, { latestLedger: 6320065, oldestLedger: 6319000 }, 3);
  const scan = await scanTreasuryEvents(rpc, id, PASS, 6319900);
  assert.deepEqual(scan.gaps, []);
  assert.equal(
    scan.movements.length,
    acct.events.flatMap((e) => movementsOfEvent(e, id, PASS)).length,
  );
});

test("dust is shown apart, counted in every sum, and its senders are named", () => {
  const T = "GDZST3XVCDTUJ76ZAV2HA72KYQODXXZ5PTMAPZGDHZ6CS7RO7MGG3DBM";
  const S1 = "GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR";
  const mv = (n: number, delta: bigint, counterparty: string): Movement => ({
    id: `${String(n).padStart(19, "0")}-0000000001`,
    source: "events",
    ledger: 100 + n,
    closedAt: 0,
    txHash: `${"a".repeat(63)}${n}`,
    asset: "native",
    delta,
    kind: "transfer",
    counterparty,
  });
  const st = buildStatement({
    network: "testnet",
    treasury: T,
    kind: "smart",
    movements: [mv(1, 1_000_000_000n, S1), mv(2, 1n, S1), mv(3, 1n, S1), mv(4, -300_000_000n, S1)],
    opening: { ledger: 99, balances: {}, kind: "creation" },
    coverage: { fromLedger: 100, throughLedger: 200, gaps: [] },
    chain: [{ asset: "native", balance: "700000002", ledger: 150, source: "t" }],
    builtAt: 0,
  });
  const a = st.assets[0];
  assert.ok(a);
  assert.equal(a.dust.count, 2);
  assert.equal(a.dust.total, "2");
  assert.deepEqual(a.dust.senders, [{ address: S1, count: 2, total: "2" }]);
  assert.equal(a.lines.length, 4, "dust lines stay in the statement");
  assert.equal(a.lines.filter((l) => l.dust).length, 2);
  assert.equal(a.closing, "700000002");
  assert.equal(a.proof.status, "holds");
});

test("a stated checkpoint proves continuity after it and says nothing before it is proven", () => {
  const T = "GDZST3XVCDTUJ76ZAV2HA72KYQODXXZ5PTMAPZGDHZ6CS7RO7MGG3DBM";
  const old: Movement = {
    id: "0000000000000000001-0000000001",
    source: "events",
    ledger: 50,
    closedAt: 0,
    txHash: "b".repeat(64),
    asset: "native",
    delta: 5n,
    kind: "transfer",
  };
  const later: Movement = {
    ...old,
    id: "0000000000000000002-0000000001",
    ledger: 120,
    delta: 7n,
    txHash: "c".repeat(64),
  };
  const chain: ChainBalance[] = [{ asset: "native", balance: "1007", ledger: 130, source: "t" }];
  const st = buildStatement({
    network: "testnet",
    treasury: T,
    kind: "smart",
    movements: [old, later],
    opening: { ledger: 100, balances: { native: "1000" }, kind: "stated" },
    coverage: { fromLedger: 40, throughLedger: 200, gaps: [] },
    chain,
    builtAt: 0,
  });
  assert.equal(st.assets[0]?.proof.status, "holds");
  assert.equal(st.assets[0]?.totals.beforeOpening, 1);
  assert.ok(
    st.notes.some(
      (n) => /stated by the person/.test(n) && /Nothing before that ledger is proven/.test(n),
    ),
  );
});

test("events from a contract that is not an asset's own are kept apart and never counted as that asset", () => {
  const T = "GDZST3XVCDTUJ76ZAV2HA72KYQODXXZ5PTMAPZGDHZ6CS7RO7MGG3DBM";
  const other = "GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR";
  const impostor = Asset.native().contractId(Networks.PUBLIC);
  const ev = (contractId: string): RpcEvent => ({
    ledger: 10,
    ledgerClosedAt: "2026-12-18T10:00:00Z",
    contractId,
    id: "0000000000042949672960-0000000001",
    txHash: "d".repeat(64),
    topic: [
      nativeToScVal("transfer", { type: "symbol" }).toXDR("base64"),
      new Address(other).toScVal().toXDR("base64"),
      new Address(T).toScVal().toXDR("base64"),
      nativeToScVal("native", { type: "string" }).toXDR("base64"),
    ],
    value: nativeToScVal(500n, { type: "i128" }).toXDR("base64"),
  });
  const real = movementsOfEvent(ev(Asset.native().contractId(PASS)), T, PASS);
  assert.equal(real[0]?.asset, "native");
  const spoof = movementsOfEvent(ev(impostor), T, PASS);
  assert.equal(
    spoof[0]?.asset,
    `contract:${impostor}`,
    "the claim of an asset name is not believed",
  );
});

test("a balance that has not changed since the books' last ledger is proved there; one that changed after it waits", () => {
  const T = "GDZST3XVCDTUJ76ZAV2HA72KYQODXXZ5PTMAPZGDHZ6CS7RO7MGG3DBM";
  const base = {
    treasury: T,
    asset: "native",
    opening: { ledger: 0, balances: {}, kind: "creation" } as const,
    computed: 500n,
    coverage: { fromLedger: 1, throughLedger: 100, gaps: [] },
  };
  const at = (stableSince: number): ChainBalance => ({
    asset: "native",
    balance: "500",
    ledger: 105,
    source: "test",
    stableSince,
  });
  assert.equal(proveAsset({ ...base, chain: at(90) }).status, "holds");
  assert.equal(proveAsset({ ...base, chain: at(103) }).status, "unproven");
  assert.equal(
    proveAsset({ ...base, chain: { ...at(90), stableSince: undefined } }).status,
    "unproven",
  );
  assert.equal(
    proveAsset({ ...base, computed: 400n, chain: at(90) }).status,
    "mismatch",
    "a difference is still a mismatch",
  );
});

test("an address that only ever sent dust is named, and one that also did anything else is not", () => {
  const T = "GDZST3XVCDTUJ76ZAV2HA72KYQODXXZ5PTMAPZGDHZ6CS7RO7MGG3DBM";
  const S1 = "GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR";
  const S2 = "GBZXN7PIRZGNMHGA7MUUUF4GWPY5AYPV6LY4UV2GL6VJGIQRXFDNMADI";
  const mv = (n: number, delta: bigint, counterparty: string): Movement => ({
    id: `${String(n).padStart(19, "0")}-0000000001`,
    source: "events",
    ledger: 100 + n,
    closedAt: 0,
    txHash: `${"c".repeat(63)}${n}`,
    asset: "native",
    delta,
    kind: "transfer",
    counterparty,
  });
  const st = buildStatement({
    network: "testnet",
    treasury: T,
    kind: "smart",
    movements: [mv(1, 1n, S1), mv(2, 1n, S2), mv(3, 50_000_000n, S2)],
    opening: { ledger: 0, balances: {}, kind: "creation" },
    coverage: { fromLedger: 1, throughLedger: 200, gaps: [] },
    chain: [{ asset: "native", balance: "50000002", ledger: 200, source: "test" }],
    builtAt: 0,
  });
  assert.deepEqual(dustOnlySenders(st), [S1]);
});
