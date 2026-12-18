import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, Keypair, nativeToScVal, StrKey, type xdr } from "@stellar/stellar-sdk";
import {
  type EventLike,
  expectedTransfers,
  reconcileTransfers,
  type TransferFact,
  transferEventsOf,
} from "./reconcile.js";

const G = (): string => Keypair.random().publicKey();
const C = (): string => StrKey.encodeContract(Keypair.random().rawPublicKey());
const sym = (s: string): xdr.ScVal => nativeToScVal(s, { type: "symbol" });
const adr = (a: string): xdr.ScVal => new Address(a).toScVal();
const i128 = (n: bigint): xdr.ScVal => nativeToScVal(n, { type: "i128" });

const event = (
  token: string,
  topics: xdr.ScVal[],
  data: xdr.ScVal,
  type = "contract",
): EventLike => ({
  event: {
    type: { name: type },
    contractId: { value: StrKey.decodeContract(token) },
    body: { value: { topics, data } },
  },
});
const call = (token: string, from: string, to: string, amount: bigint) => ({
  contract: token,
  function: "transfer",
  args: [adr(from), adr(to), i128(amount)],
});

const treasury = C();
const token = C();
const ana = G();
const ben = G();

test("transfer events are read with three or four topics and a plain or mapped amount", () => {
  const withAsset = event(
    token,
    [sym("transfer"), adr(treasury), adr(ana), nativeToScVal("native")],
    i128(5n),
  );
  const mapped = event(
    token,
    [sym("transfer"), adr(treasury), adr(ben)],
    nativeToScVal(
      { amount: 7n, to_muxed_id: 3n },
      { type: { amount: ["symbol", "i128"], to_muxed_id: ["symbol", "u64"] } },
    ),
  );
  const other = event(token, [sym("mint"), adr(ana)], i128(1n));
  const diagnostic = event(
    token,
    [sym("transfer"), adr(treasury), adr(ana)],
    i128(1n),
    "diagnostic",
  );
  const got = transferEventsOf([withAsset, mapped, other, diagnostic]);
  assert.deepEqual(got, [
    { token, from: treasury, to: ana, amount: 5n },
    { token, from: treasury, to: ben, amount: 7n },
  ]);
});

test("the decode's transfers are the treasury's own, and a muxed recipient counts by its base address", () => {
  const exp = expectedTransfers(
    [
      call(token, treasury, ana, 5n),
      call(token, G(), ben, 9n),
      { contract: token, function: "approve", args: [] },
    ],
    treasury,
  );
  assert.deepEqual(exp, [{ token, from: treasury, to: ana, amount: 5n }]);
});

const T = (to: string, amount: bigint, from = treasury, t = token): TransferFact => ({
  token: t,
  from,
  to,
  amount,
});

test("events that equal the decode reconcile, in any order, duplicates counted", () => {
  const r = reconcileTransfers(
    [T(ana, 5n), T(ben, 7n), T(ana, 5n)],
    [T(ana, 5n), T(ana, 5n), T(ben, 7n)],
    treasury,
  );
  assert.deepEqual(r, { ok: true, matched: 3, mismatches: [] });
});

test("a fee on transfer is caught: a smaller amount to the payee and an extra movement to a collector", () => {
  const collector = G();
  const r = reconcileTransfers(
    [T(ana, 100n)],
    [T(ana, 99n), T(collector, 1n)],
    treasury,
    (_t, a) => `${a} units`,
  );
  assert.equal(r.ok, false);
  assert.equal(r.mismatches.length, 3);
  assert.match(r.mismatches[0] ?? "", /decode says 100 units goes to/);
  assert.match(r.mismatches.join(" "), /moves 99 units from the treasury/);
  assert.match(r.mismatches.join(" "), /moves 1 units from the treasury/);
});

test("a missing, extra or redirected transfer blocks; movements between others do not", () => {
  assert.equal(reconcileTransfers([T(ana, 5n)], [], treasury).ok, false);
  assert.equal(reconcileTransfers([], [T(ana, 5n)], treasury).ok, false);
  assert.equal(reconcileTransfers([T(ana, 5n)], [T(ben, 5n)], treasury).ok, false);
  assert.equal(reconcileTransfers([T(ana, 5n)], [T(ana, 5n), T(ben, 3n, ana)], treasury).ok, true);
  assert.equal(reconcileTransfers([T(ana, 5n)], [T(ana, 5n, treasury, C())], treasury).ok, false);
  assert.equal(reconcileTransfers([], [], treasury).ok, true);
});
