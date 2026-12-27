import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import type { PolicyView, RuleView } from "../accounts/rules.js";
import { ed25519Signer, type SignerRef, signerId } from "../accounts/signers.js";
import type { OrderState } from "../orders/terms.js";
import type { SmartState } from "../proposals/revalidate.js";
import { TESTNET_CONTRACTS as C } from "../testnet-contracts.js";
import { drillLoss } from "./drill.js";
import { buildAuthorityMap } from "./map.js";
import { renderAuthorityMap, renderDrill } from "./render.js";

const raw = (n: number): Uint8Array => new Uint8Array(32).fill(n);
const ACCOUNT = StrKey.encodeContract(raw(1));
const TOKEN = C.nativeAsset;
const POLICY = StrKey.encodeContract(raw(7));
const PAYEE = StrKey.encodeEd25519PublicKey(raw(9));
const pub = (n: number): Uint8Array =>
  Keypair.fromRawEd25519Seed(Buffer.from(raw(100 + n))).rawPublicKey();
const person = (n: number): SignerRef => ed25519Signer(C.ed25519Verifier, pub(n));
const team = [1, 2, 3].map(person);
const threshold = (n: number): PolicyView => ({
  address: C.thresholdPolicy,
  kind: "threshold",
  threshold: n,
  policyId: 0,
});
const gov: RuleView = {
  id: 1,
  name: "governance",
  scope: { kind: "call", contract: ACCOUNT },
  validUntil: null,
  signers: team,
  signerIds: [0, 1, 2],
  policies: [threshold(2)],
};
const payout: RuleView = {
  id: 2,
  name: "payout XLM",
  scope: { kind: "call", contract: TOKEN },
  validUntil: null,
  signers: team,
  signerIds: [0, 1, 2],
  policies: [
    threshold(2),
    {
      address: C.spendingLimitPolicy,
      kind: "spending-limit",
      limit: 5_000_0000000n,
      periodLedgers: 17_280,
      policyId: 1,
    },
  ],
};
const order = (left: number): OrderState => ({
  token: TOKEN,
  payee: PAYEE,
  amount: 1_500_0000000n,
  periodSeconds: 2_592_000n,
  payments: 12,
  paymentsLeft: left,
  nextDue: 1_800_000_000n,
});
const orderRule = (id: number, left: number): RuleView => ({
  id,
  name: `rent ${id}`,
  scope: { kind: "call", contract: TOKEN },
  validUntil: null,
  signers: [],
  signerIds: [],
  policies: [{ address: POLICY, kind: "standing-order", order: order(left) }],
});
const state = (rules: RuleView[]): SmartState => ({
  ledger: 5_000_000,
  wasmHash: C.accountWasmHash,
  rules,
  units: { [TOKEN]: { symbol: "XLM", decimals: 7 } },
});
const mapOf = (rules: RuleView[]) =>
  buildAuthorityMap({ kind: "smart", account: ACCOUNT, state: state(rules) });

test("an order is a route nobody signs for, its own capability, and not a way to move the token", () => {
  const m = mapOf([gov, payout, orderRule(3, 7)]);
  const route = m.routes.find((r) => r.id === "rule:3");
  assert.equal(route?.status, "usable");
  assert.deepEqual(route?.members, []);
  assert.match(
    route?.requirement ?? "",
    /^anyone may send exactly 1500 XLM to G.*no sooner than every 30 days.*7 of 12 left/,
  );
  assert.equal(route?.order?.paymentsLeft, 7);
  const ids = m.capabilities.map((c) => c.id);
  assert.deepEqual(ids, ["governance", `move:${TOKEN}`, "order:3"]);
  const move = m.capabilities.find((c) => c.id === `move:${TOKEN}`);
  assert.equal(move?.unlimited, false);
  assert.deepEqual(move?.routes, ["rule:2"]);
  const cap = m.capabilities.find((c) => c.id === "order:3");
  assert.equal(cap?.kind, "standing-order");
  assert.equal(cap?.possible, true);
  assert.equal(cap?.fewest, 0);
  assert.deepEqual(cap?.lossStopsKeys, []);
  assert.deepEqual(m.lossStops, []);
});

test("spending power is the payout limit per period plus each order's amount per period", () => {
  const m = mapOf([gov, payout, orderRule(3, 7), orderRule(4, 2)]);
  assert.equal(m.spendingPower?.length, 1);
  assert.match(
    m.spendingPower?.[0]?.text ?? "",
    /^up to 5000 XLM per day through payouts its signers approve, plus 1500 XLM every 30 days to G\S+ by standing order, plus 1500 XLM every 30 days/,
  );
  const text = renderAuthorityMap(m, "testnet");
  assert.match(text, /Spending power without a signature for each payment:/);
  assert.match(text, /needs:\s+no signature: anyone may send exactly 1500 XLM/);
  assert.match(text, /No signer is needed: anyone may send it/);
});

test("a finished order is unusable and adds nothing to the spending power", () => {
  const m = mapOf([gov, payout, orderRule(3, 0)]);
  assert.equal(m.routes.find((r) => r.id === "rule:3")?.status, "unusable");
  assert.equal(m.capabilities.find((c) => c.id === "order:3")?.possible, false);
  assert.equal(m.spendingPower, undefined);
});

test("a treasury without orders has no spending power section", () => {
  const m = mapOf([gov, payout]);
  assert.equal(m.spendingPower, undefined);
  assert.doesNotMatch(renderAuthorityMap(m, "testnet"), /Spending power/);
});

test("the drill says orders keep paying whatever signers are lost, until governance cancels them", () => {
  const all = team.map(signerId);
  const drill = drillLoss(
    { kind: "smart", account: ACCOUNT, state: state([gov, payout, orderRule(3, 7)]) },
    all,
  );
  const order = drill.capabilities.find((c) => c.id === "order:3");
  assert.equal(order?.status, "remains");
  assert.ok(drill.capabilities.find((c) => c.id === "governance")?.status === "gone");
  assert.ok(
    drill.summary.some((s) =>
      /A standing order keeps paying whatever signers are lost.*until governance cancels it/.test(
        s,
      ),
    ),
    drill.summary.join("\n"),
  );
  assert.ok(!drill.summary.includes("Nothing can be done with this treasury any more."));
  assert.match(renderDrill(drill), /REMAINS .*standing order/);
});

test("the order's route is named once with its quoted name and rule number, never with doubled quotes", () => {
  const m = mapOf([gov, payout, orderRule(3, 7)]);
  const text = renderAuthorityMap(m, "testnet");
  assert.match(text, /Send the next payment of the standing order "rent 3" \(rule 3\) \(/);
  assert.doesNotMatch(text, /""/);
});
