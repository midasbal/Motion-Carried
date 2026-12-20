import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { foldToFit } from "./fold.js";
import { buildStatement } from "./statement.js";
import type { Movement } from "./types.js";

const TREASURY = Keypair.random().publicKey();
const SENDERS = Array.from({ length: 600 }, () => Keypair.random().publicKey());

const incoming = (n: number, delta: bigint, who: string, asset = "native"): Movement => ({
  id: `${String(1000 + n).padStart(19, "0")}-0000000001`,
  source: "events",
  ledger: 1000 + n,
  closedAt: 1_800_000_000 + n,
  txHash: String(n).padStart(64, "a"),
  asset,
  delta,
  kind: "transfer",
  counterparty: who,
});

const payment = (n: number, delta: bigint): Movement => ({
  ...incoming(n, delta, SENDERS[0] as string),
  id: `${String(1000 + n).padStart(19, "0")}-0000000002`,
});

/** 0.0011 XLM: just above the default dust line of 0.001 XLM. */
const JUST_ABOVE = 11_000n;

test("a flood just above the dust line cannot push the treasury's own payments out of a full book", () => {
  // 500 transfers from 500 different senders, each just above the dust line, then ten real payments
  // after them in a book with room for 100 rows and a soft limit of 50.
  const flood = SENDERS.slice(0, 500).map((who, i) => incoming(i, JUST_ABOVE, who));
  const payments = Array.from({ length: 10 }, (_, i) => payment(600 + i, -5_000_000n));
  const out = foldToFit([...flood, ...payments], { room: 100, noiseRoom: 50 });
  assert.equal(out.droppedFrom, undefined, "nothing is left out");
  assert.equal(out.dropped, 0);
  assert.ok(out.movements.length <= 100, `${out.movements.length} rows`);
  for (const p of payments) {
    assert.ok(
      out.movements.some((m) => m.id === p.id),
      "every outgoing payment is kept as it was",
    );
  }
  const noise = out.movements.filter((m) => m.delta > 0n);
  assert.equal(
    noise.reduce((n, m) => n + m.delta, 0n),
    500n * JUST_ABOVE,
    "every unit of the flood is still counted",
  );
  assert.equal(
    noise.reduce((n, m) => n + (m.folded ?? 1), 0),
    500,
  );
  assert.ok(
    noise.filter((m) => m.folded !== undefined).every((m) => m.bulk === true),
    "rows that took in transfers above the dust line are marked, not passed off as dust",
  );
});

test("a statement counts a folded row above the dust line, says so, and still proves", () => {
  const flood = SENDERS.slice(0, 200).map((who, i) => incoming(i, JUST_ABOVE, who));
  const paid = payment(700, -3_000_000n);
  const out = foldToFit([...flood, paid], { room: 20, noiseRoom: 10 });
  const st = buildStatement({
    network: "testnet",
    treasury: TREASURY,
    kind: "classic",
    movements: out.movements,
    opening: { ledger: 0, balances: {}, kind: "creation" },
    coverage: { fromLedger: 1, throughLedger: 2000, gaps: [] },
    chain: [
      {
        asset: "native",
        balance: String(200n * JUST_ABOVE - 3_000_000n),
        ledger: 2000,
        source: "t",
      },
    ],
    builtAt: 0,
  });
  const native = st.assets[0];
  assert.ok(native);
  assert.equal(native.proof.status, "holds");
  assert.equal(native.dust.count, 0, "none of it is dust");
  assert.ok(native.lines.every((l) => !l.dust));
  assert.ok(st.notes.some((n) => /incoming transfers.*folded.*book was filling up/.test(n)));
});

test("tiny transfers are folded as dust, and dust and larger transfers are not mixed up", () => {
  const tiny = SENDERS.slice(0, 50).map((who, i) => incoming(i, 5n, who));
  const larger = incoming(900, 50_000_000n, SENDERS[60] as string);
  const out = foldToFit([...tiny, larger], { room: 1000, noiseRoom: 1000 });
  assert.ok(out.movements.some((m) => m.id === larger.id));
  assert.equal(out.movements.filter((m) => m.bulk).length, 0);
  assert.equal(out.movements.length, 51, "dust from distinct senders stays one row each");
  const same = Array.from({ length: 30 }, (_, i) => incoming(i, 5n, SENDERS[1] as string));
  const folded = foldToFit(same, { room: 1000, noiseRoom: 1000 });
  assert.equal(folded.movements.length, 1);
  assert.equal(folded.movements[0]?.folded, 30);
  assert.equal(folded.movements[0]?.bulk, undefined);
});

test("a folded row is named by the transfers it holds, so the same transfers read again give the same row", () => {
  const dust = [incoming(1, 5n, SENDERS[1] as string), incoming(2, 5n, SENDERS[1] as string)];
  const a = foldToFit(dust, { room: 100, noiseRoom: 100 });
  const b = foldToFit([...dust].reverse(), { room: 100, noiseRoom: 100 });
  assert.deepEqual(
    a.movements.map((m) => m.id),
    b.movements.map((m) => m.id),
  );
  const later = foldToFit(
    [incoming(3, 5n, SENDERS[1] as string), incoming(4, 5n, SENDERS[1] as string)],
    { room: 100, noiseRoom: 100 },
  );
  assert.notEqual(a.movements[0]?.id, later.movements[0]?.id, "other transfers are another row");
});

test("dust is judged by the token's own decimals", () => {
  const token = `contract:C${"B".repeat(55)}`;
  // With 18 decimals the dust line is 10^15 units; with the default seven it is 10^4.
  const small = Array.from({ length: 20 }, (_, i) =>
    incoming(i, 10n ** 14n, SENDERS[2] as string, token),
  );
  const seven = foldToFit(small, { room: 100, noiseRoom: 100 });
  assert.equal(seven.movements.length, 20, "judged as seven decimals, none of it is dust");
  const eighteen = foldToFit(small, { room: 100, noiseRoom: 100, decimals: { [token]: 18 } });
  assert.equal(eighteen.movements.length, 1);
  assert.equal(eighteen.movements[0]?.folded, 20);
});
