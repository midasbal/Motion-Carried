import assert from "node:assert/strict";
import { test } from "node:test";
import { Asset, Keypair, Memo, Operation } from "@stellar/stellar-sdk";
import { composeClassicPayout } from "./payout/compose.js";
import { type ClassicPlan, classicPlanToken, payoutPlanToken, planToken } from "./plan-token.js";

const account = Keypair.random().publicKey();
const payee = Keypair.random().publicKey();
const other = Keypair.random().publicKey();
const pay = (amount = "1", source?: string) =>
  Operation.payment({
    destination: payee,
    asset: Asset.native(),
    amount,
    ...(source ? { source } : {}),
  });

const base: ClassicPlan = {
  source: account,
  sequence: "10",
  fee: "100",
  lifetimeSeconds: 120,
  operations: [pay()],
};

test("a plan's code is the same every time and is not read off the account", () => {
  assert.equal(classicPlanToken(base), classicPlanToken({ ...base }));
  assert.match(classicPlanToken(base), /^[0-9a-f]{8}$/);
  assert.match(classicPlanToken(base, 12), /^[0-9a-f]{12}$/);
  assert.notEqual(classicPlanToken(base), account.slice(-8));
  assert.equal(planToken("a", 8), planToken("a", 8));
  assert.notEqual(planToken("a", 8), planToken("b", 8));
});

test("two plans that differ only in a fee, a validity, a memo, a sequence number, an account or one operation get different codes", () => {
  const codes = new Set([
    classicPlanToken(base),
    classicPlanToken({ ...base, fee: "101" }),
    classicPlanToken({ ...base, lifetimeSeconds: 121 }),
    classicPlanToken({ ...base, memo: Memo.text("a") }),
    classicPlanToken({ ...base, memo: Memo.text("b") }),
    classicPlanToken({ ...base, memo: Memo.id("5") }),
    classicPlanToken({ ...base, sequence: "11" }),
    classicPlanToken({ ...base, source: other }),
    classicPlanToken({ ...base, operations: [pay("2")] }),
    classicPlanToken({ ...base, operations: [pay("1", other)] }),
    classicPlanToken({ ...base, operations: [pay(), pay()] }),
  ]);
  assert.equal(codes.size, 11);
  assert.equal(
    classicPlanToken({ ...base, sequence: 10n }),
    classicPlanToken(base),
    "a sequence number is the same whether text or a number",
  );
});

test("a hash memo and a text memo with the same characters do not collide", () => {
  const hex = "ab".repeat(32);
  assert.notEqual(
    classicPlanToken({ ...base, memo: Memo.hash(hex) }),
    classicPlanToken({ ...base, memo: Memo.text(hex.slice(0, 28)) }),
  );
  assert.notEqual(
    classicPlanToken({ ...base, memo: Memo.hash(hex) }),
    classicPlanToken({ ...base, memo: Memo.hash("cd".repeat(32)) }),
  );
});

test("a payout's code is the same for two drafts of the same payment and moves with what is paid", () => {
  const draft = (p: { sequence?: string; now?: number; amount?: string; fee?: string }) =>
    composeClassicPayout({
      account,
      creator: other,
      accountSequence: p.sequence ?? "10",
      lines: [{ line: 1, to: payee, amount: p.amount ?? "1", asset: { kind: "native" } }],
      create: new Set(),
      networkPassphrase: "Test SDF Network ; September 2015",
      network: "testnet",
      now: p.now ?? 1_000_000,
      ...(p.fee ? { baseFee: p.fee } : {}),
    }).proposal;
  const first = payoutPlanToken(draft({}));
  const later = draft({ sequence: "11", now: 2_000_000 });
  assert.notEqual(draft({}).id, later.id, "the id moves from run to run");
  assert.equal(payoutPlanToken(later), first);
  assert.notEqual(payoutPlanToken(draft({ amount: "2" })), first);
  assert.notEqual(payoutPlanToken(draft({ fee: "200" })), first);
});
