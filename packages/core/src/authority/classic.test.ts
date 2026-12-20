import assert from "node:assert/strict";
import { test } from "node:test";
import { Asset, Keypair, Operation, type xdr } from "@stellar/stellar-sdk";
import { lockoutOf } from "../classic/authority.js";
import { type ClassicAccountInfo, operationCategory } from "../classic/threshold.js";
import { planClassicGovern } from "../govern/classic.js";
import { CLASSIC_OPERATIONS, classicAuthorityMap } from "./classic.js";
import { drillEachKey, drillLoss } from "./drill.js";
import { buildAuthorityMap } from "./map.js";

const keys = Array.from({ length: 5 }, () => Keypair.random());
const g = (i: number): string => (keys[i] as Keypair).publicKey();
const treasury = Keypair.random().publicKey();

function account(
  weights: readonly number[],
  thresholds = { low: 1, medium: 2, high: 2 },
  extra: ClassicAccountInfo["signers"] = [],
): ClassicAccountInfo {
  return {
    id: treasury,
    signers: [
      ...weights.map((weight, i) => ({ key: g(i), weight, type: "ed25519_public_key" })),
      ...extra,
    ],
    thresholds,
  };
}
const cap = (a: ClassicAccountInfo, id: string) => {
  const found = classicAuthorityMap(a).capabilities.find((c) => c.id === id);
  assert.ok(found, id);
  return found;
};

test("2 of 3 equal weights: any two pay and change signers, no key alone, no key needed", () => {
  const a = account([1, 1, 1]);
  const payments = cap(a, "payments");
  assert.equal(payments.fewest, 2);
  assert.equal(payments.groupCount, 3);
  assert.deepEqual(payments.aloneKeys, []);
  assert.deepEqual(payments.lossStopsKeys, []);
  assert.equal(cap(a, "signers").fewest, 2);
  assert.equal(cap(a, "low").aloneKeys.length, 3, "a low threshold of 1 is met by every key");
  const map = classicAuthorityMap(a);
  assert.deepEqual(map.lossStops, []);
  assert.equal(map.aloneKeys.length, 3);
  assert.equal(map.thresholds?.find((t) => t.category === "high")?.required, 2);
});

test("weights 3, 2, 1, 1 with thresholds 3, 5, 6: the heavy keys are needed, only the 3 acts alone", () => {
  const a = account([3, 2, 1, 1], { low: 3, medium: 5, high: 6 });
  assert.deepEqual(cap(a, "low").aloneKeys, [g(0)]);
  assert.deepEqual(cap(a, "payments").aloneKeys, []);
  assert.deepEqual(cap(a, "payments").lossStopsKeys, [g(0)]);
  assert.deepEqual(cap(a, "signers").lossStopsKeys, [g(0), g(1)]);
  assert.equal(cap(a, "signers").fewest, 3);
});

test("an account with only a hash signer: it cannot approve anything, nothing is possible", () => {
  const a: ClassicAccountInfo = {
    id: treasury,
    signers: [{ key: "XHASH", weight: 1, type: "sha256_hash" }],
    thresholds: { low: 1, medium: 1, high: 1 },
  };
  const map = classicAuthorityMap(a);
  assert.equal(map.signers[0]?.canApprove, false);
  assert.match(map.signers[0]?.note ?? "", /cannot approve a payment/);
  assert.ok(map.capabilities.every((c) => !c.possible && c.fewest === null));
  assert.match(map.routes[0]?.why ?? "", /add up to 0/);
  assert.equal(map.notes.length, 1);
});

test("the account's own key counts with its weight and is named as such", () => {
  const a: ClassicAccountInfo = {
    id: treasury,
    signers: [
      { key: treasury, weight: 2, type: "ed25519_public_key" },
      { key: g(0), weight: 1, type: "ed25519_public_key" },
    ],
    thresholds: { low: 1, medium: 2, high: 2 },
  };
  assert.deepEqual(cap(a, "payments").aloneKeys, [treasury]);
  assert.deepEqual(cap(a, "payments").lossStopsKeys, [treasury]);
  assert.match(classicAuthorityMap(a).signers[0]?.label ?? "", /the account's own key/);
});

test("the shared lockout arithmetic and the map agree on which thresholds are out of reach", () => {
  const a = account([1, 1], { low: 1, medium: 2, high: 3 });
  const lock = lockoutOf(a.signers, a.thresholds);
  const map = classicAuthorityMap(a);
  assert.equal(map.routes.find((r) => r.id === "threshold:high")?.status, "unusable");
  assert.equal(lock.signers, true);
  assert.equal(map.routes.find((r) => r.id === "threshold:medium")?.status, "usable");
  assert.equal(lock.payments, false);
});

// ---------------------------------------------------------------- the operations table

const sample: Record<string, () => xdr.Operation> = {
  allowTrust: () => Operation.allowTrust({ trustor: g(1), assetCode: "USD", authorize: 1 }),
  setTrustLineFlags: () =>
    Operation.setTrustLineFlags({
      trustor: g(1),
      asset: new Asset("USD", g(0)),
      flags: { authorized: true },
    }),
  bumpSequence: () => Operation.bumpSequence({ bumpTo: "100" }),
  claimClaimableBalance: () =>
    Operation.claimClaimableBalance({ balanceId: `00000000${"ab".repeat(32)}` }),
  inflation: () => Operation.inflation({}),
  payment: () => Operation.payment({ destination: g(1), asset: Asset.native(), amount: "1" }),
  pathPaymentStrictReceive: () =>
    Operation.pathPaymentStrictReceive({
      sendAsset: Asset.native(),
      sendMax: "2",
      destination: g(1),
      destAsset: new Asset("USD", g(0)),
      destAmount: "1",
      path: [],
    }),
  pathPaymentStrictSend: () =>
    Operation.pathPaymentStrictSend({
      sendAsset: Asset.native(),
      sendAmount: "2",
      destination: g(1),
      destAsset: new Asset("USD", g(0)),
      destMin: "1",
      path: [],
    }),
  manageSellOffer: () =>
    Operation.manageSellOffer({
      selling: Asset.native(),
      buying: new Asset("USD", g(0)),
      amount: "1",
      price: "1",
    }),
  changeTrust: () => Operation.changeTrust({ asset: new Asset("USD", g(0)) }),
  createAccount: () => Operation.createAccount({ destination: g(1), startingBalance: "2" }),
  manageData: () => Operation.manageData({ name: "a", value: "b" }),
  invokeHostFunction: () =>
    Operation.invokeContractFunction({
      contract: "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
      function: "f",
      args: [],
    }),
  extendFootprintTtl: () => Operation.extendFootprintTtl({ extendTo: 100 }),
  restoreFootprint: () => Operation.restoreFootprint({}),
  setOptionsOther: () => Operation.setOptions({ homeDomain: "example.org" }),
  setOptionsAuthority: () => Operation.setOptions({ lowThreshold: 1 }),
  accountMerge: () => Operation.accountMerge({ destination: g(1) }),
};

test("every operation in the table falls under the threshold the table names", () => {
  for (const row of CLASSIC_OPERATIONS) {
    for (const name of row.operations) {
      const build = sample[name];
      assert.ok(build, `no sample for ${name}`);
      assert.equal(operationCategory(build()), row.category, name);
    }
  }
  const covered = new Set(CLASSIC_OPERATIONS.flatMap((r) => r.operations));
  assert.deepEqual([...covered].sort(), Object.keys(sample).sort());
});

// ---------------------------------------------------------------- the drill

const input = (a: ClassicAccountInfo) => ({ kind: "classic" as const, account: a });

test("losing one of three: payments and signers remain, and the draft is what the planner builds", () => {
  const a = account([1, 1, 1]);
  const drill = drillLoss(input(a), [g(0)]);
  assert.equal(drill.recovery.possible, true);
  assert.deepEqual(drill.gone, []);
  assert.equal(drill.draft?.status, "ready");
  const planned = planClassicGovern(a, { removeSigners: [g(0)] });
  assert.deepEqual(drill.draft?.steps, planned.steps);
  assert.deepEqual(drill.draft?.findings, planned.findings);
  assert.match(drill.draft?.notes.join(" ") ?? "", /dry run/);
  assert.match(drill.draft?.notes.join(" ") ?? "", /No replacement key/);
});

test("a replacement key is added in the same change", () => {
  const a = account([1, 1, 1]);
  const drill = drillLoss(input(a), [g(0)], { replaceWith: [{ key: g(4) }] });
  const planned = planClassicGovern(a, {
    removeSigners: [g(0)],
    addSigners: [{ key: g(4), weight: 1 }],
  });
  assert.deepEqual(drill.draft?.steps, planned.steps);
});

test("losing two of three: the signers can never be changed, said plainly, and there is no draft", () => {
  const drill = drillLoss(input(account([1, 1, 1])), [g(0), g(1)]);
  assert.equal(drill.recovery.possible, false);
  assert.match(drill.recovery.reason, /cannot be changed again/);
  assert.equal(drill.draft, undefined);
  assert.ok(drill.gone.includes("signers") && drill.gone.includes("payments"));
  assert.deepEqual(drill.remains, ["low"]);
  assert.match(drill.summary.join(" "), /no signer can be replaced/);
});

test("the drill agrees with the shared lockout arithmetic on what the remaining keys can do", () => {
  const a = account([3, 2, 1, 1], { low: 3, medium: 5, high: 6 });
  for (const lost of [[g(0)], [g(1)], [g(2), g(3)], [g(0), g(3)]]) {
    const left = a.signers.filter((s) => !lost.includes(s.key));
    const lock = lockoutOf(left, a.thresholds);
    const drill = drillLoss(input(a), lost);
    const gone = (id: string): boolean => drill.gone.includes(id);
    assert.equal(gone("payments"), lock.payments);
    assert.equal(gone("signers"), lock.signers);
    assert.equal(gone("low"), lock.low);
  }
});

test("a threshold the remaining keys cannot reach is refused, and lowered only when allowed", () => {
  const a = account([1, 1, 1], { low: 1, medium: 3, high: 2 });
  const refused = drillLoss(input(a), [g(0)]);
  assert.equal(refused.recovery.possible, true);
  assert.equal(refused.draft?.status, "refused");
  assert.match(refused.draft?.refused.join(" ") ?? "", /payments need 3/);
  const lowered = drillLoss(input(a), [g(0)], { allowLowering: true });
  assert.equal(lowered.draft?.status, "ready");
  assert.deepEqual(lowered.draft?.classic?.thresholds, { medium: 2 });
  assert.match(lowered.draft?.notes.join(" ") ?? "", /Lowers the medium threshold from 3 to 2/);
});

test("losing the account's own key sets its weight to 0 rather than removing a signer", () => {
  const a: ClassicAccountInfo = {
    id: treasury,
    signers: [
      { key: treasury, weight: 1, type: "ed25519_public_key" },
      { key: g(0), weight: 1, type: "ed25519_public_key" },
      { key: g(1), weight: 1, type: "ed25519_public_key" },
    ],
    thresholds: { low: 1, medium: 2, high: 2 },
  };
  const drill = drillLoss(input(a), [treasury]);
  assert.equal(drill.draft?.status, "ready");
  assert.equal(drill.draft?.classic?.masterWeight, 0);
  assert.deepEqual(drill.draft?.classic?.removeSigners, []);
});

test("a name that is no signer is reported and nothing is lost", () => {
  const drill = drillLoss(input(account([1, 1, 1])), [g(4)]);
  assert.deepEqual(drill.notFound, [g(4)]);
  assert.deepEqual(drill.lost, []);
  assert.equal(drill.draft, undefined);
});

test("every key in turn: weights 3, 2, 1, 1 name the keys that freeze the signer list", () => {
  const a = account([3, 2, 1, 1], { low: 3, medium: 5, high: 6 });
  const each = drillEachKey(input(a));
  assert.equal(each.rows.length, 4);
  assert.deepEqual(each.freezers, [g(0), g(1)]);
  assert.deepEqual(each.stoppers, [g(0), g(1)]);
  assert.equal(each.rows[0]?.recoveryPossible, false);
  assert.equal(each.rows[2]?.recoveryPossible, true);
  assert.deepEqual(drillEachKey(input(account([1, 1, 1]))).stoppers, []);
});

test("the map and the drill are plain data: they survive a JSON round trip unchanged", () => {
  const a = account([3, 2, 1, 1], { low: 3, medium: 5, high: 6 });
  const map = buildAuthorityMap(input(a));
  assert.deepEqual(JSON.parse(JSON.stringify(map)), map);
  const drill = drillLoss(input(a), [g(2)]);
  assert.deepEqual(JSON.parse(JSON.stringify(drill)), drill);
});
