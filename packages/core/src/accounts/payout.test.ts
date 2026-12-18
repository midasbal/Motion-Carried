import assert from "node:assert/strict";
import { test } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import {
  batchRuleIds,
  batchTransferCall,
  checkRecipients,
  describeRecipient,
  PayoutRefused,
  payoutTotal,
  splitIntoChunks,
  transferCall,
} from "./payout.js";

const g = (n: number): string => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));
const c = (n: number): string => StrKey.encodeContract(Buffer.alloc(32, n));
const idBytes = (id: bigint): Buffer => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(id);
  return b;
};
const m = (n: number, id: bigint): string =>
  StrKey.encodeMed25519PublicKey(Buffer.concat([Buffer.alloc(32, n), idBytes(id)]));
const w = (n: number, id: bigint): string =>
  StrKey.encodeMuxedContract(Buffer.concat([Buffer.alloc(32, n), idBytes(id)]));

const ACCOUNT = c(1);
const TOKEN = c(2);
const BATCH = c(3);
const ctx = { account: ACCOUNT, token: TOKEN, batchContracts: [BATCH] };
const pay = (to: string, amount = 5n) => ({ to, amount });

test("addresses are described with their muxed id", () => {
  assert.deepEqual(describeRecipient(g(7)), { input: g(7), kind: "account", base: g(7) });
  assert.equal(describeRecipient(c(7)).kind, "contract");
  const mm = describeRecipient(m(7, 4242n));
  assert.equal(mm.kind, "muxed-account");
  assert.equal(mm.base, g(7));
  assert.equal(mm.muxId, 4242n);
  const ww = describeRecipient(w(7, 77n));
  assert.equal(ww.kind, "muxed-contract");
  assert.equal(ww.base, c(7));
  assert.equal(ww.muxId, 77n);
  assert.throws(() => describeRecipient("not an address"), /not a Stellar address/);
});

test("the batch contract, the token and the treasury are refused as recipients", () => {
  const r = checkRecipients(ctx, [pay(BATCH), pay(TOKEN), pay(ACCOUNT)]);
  assert.equal(r.refusals.length, 3);
  assert.match(r.refusals[0] ?? "", /lost forever/);
  assert.match(r.refusals[1] ?? "", /token contract itself/);
  assert.match(r.refusals[2] ?? "", /treasury itself/);
});

test("a muxed address of a refused contract is refused too", () => {
  const r = checkRecipients(ctx, [pay(w(3, 9n)), pay(w(2, 9n)), pay(w(1, 9n))]);
  assert.equal(r.refusals.length, 3);
});

test("other contracts and muxed addresses are flagged, plain accounts are not", () => {
  const r = checkRecipients(ctx, [pay(g(9)), pay(c(9)), pay(m(9, 4242n)), pay(w(9, 77n))]);
  assert.deepEqual(r.refusals, []);
  const byIndex = (i: number) => r.notes.filter((n) => n.index === i).map((n) => n.message);
  assert.deepEqual(byIndex(0), []);
  assert.match(byIndex(1)[0] ?? "", /a contract .*can receive and use these funds/);
  assert.match(byIndex(2)[0] ?? "", /id 4242/);
  assert.equal(byIndex(3).length, 2);
  assert.match(byIndex(3).join(" "), /id 77/);
});

test("empty payouts, bad amounts and bad addresses are refused", () => {
  assert.match(checkRecipients(ctx, []).refusals[0] ?? "", /no recipients/);
  assert.match(checkRecipients(ctx, [pay(g(9), 0n)]).refusals[0] ?? "", /not positive/);
  assert.match(checkRecipients(ctx, [pay("nonsense")]).refusals[0] ?? "", /not a Stellar address/);
  assert.equal(new PayoutRefused(["a", "b"]).reasons.length, 2);
});

test("chunks keep order and sizes, and calls carry one context per payment", () => {
  const lines = Array.from({ length: 20 }, (_, i) => pay(g(10 + i), BigInt(i + 1)));
  const chunks = splitIntoChunks(lines, 8);
  assert.deepEqual(
    chunks.map((x) => x.length),
    [8, 8, 4],
  );
  assert.equal(chunks.flat()[19]?.amount, 20n);
  assert.equal(payoutTotal(lines), 210n);
  assert.throws(() => splitIntoChunks(lines, 0), /positive whole number/);
  assert.deepEqual(batchRuleIds(3, 2, 3), [3, 2, 2, 2]);
  const call = batchTransferCall(BATCH, TOKEN, ACCOUNT, lines.slice(0, 2));
  assert.equal(call.function, "batch_transfer");
  assert.equal(call.args.length, 3);
  const t = transferCall(TOKEN, ACCOUNT, pay(m(9, 5n)));
  assert.equal(t.function, "transfer");
  assert.equal(t.args.length, 3);
});

test("transfer and batch calls refuse amounts that are not positive or do not fit an i128", () => {
  const line = (amount: bigint) => ({ to: g(7), amount });
  assert.doesNotThrow(() => transferCall(TOKEN, ACCOUNT, line(1n)));
  assert.doesNotThrow(() => transferCall(TOKEN, ACCOUNT, line((1n << 127n) - 1n)));
  for (const bad of [0n, -5n, 1n << 127n]) {
    assert.throws(() => transferCall(TOKEN, ACCOUNT, line(bad)), /amount/);
    assert.throws(
      () => batchTransferCall(BATCH, TOKEN, ACCOUNT, [line(1n), line(bad)]),
      /payment 2/,
    );
  }
  assert.throws(() => batchTransferCall(BATCH, TOKEN, ACCOUNT, []), /at least one/);
});

test("a recipient entered twice is noted, not refused", () => {
  const out = checkRecipients(ctx, [pay(g(7)), pay(g(8)), pay(g(7))]);
  assert.deepEqual(out.refusals, []);
  assert.equal(out.notes.length, 1);
  assert.match(out.notes[0]?.message ?? "", /Payment 3 goes to the same address as payment 1/);
  assert.equal(checkRecipients(ctx, [pay(g(7), 1n << 127n)]).refusals.length, 1);
});
