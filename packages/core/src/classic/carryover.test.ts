import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { type ClassicMemberFacts, carryOverFrom, memberPlanFrom } from "./carryover.js";

const G = (): string => Keypair.random().publicKey();
const ED = "ed25519_public_key";

function info(
  weights: number[],
  t: [number, number, number],
  extra: { key: string; weight: number; type: string }[] = [],
) {
  const id = G();
  return {
    id,
    signers: [
      ...weights.map((weight) => ({ key: G(), weight, type: ED })),
      ...extra,
      { key: id, weight: 0, type: ED },
    ],
    thresholds: { low: t[0], medium: t[1], high: t[2] },
  };
}

const codes = (p: { findings: readonly { code: string }[] }): string[] =>
  p.findings.map((f) => f.code);

test("2 of 3 member: the medium threshold applies and nothing is wrong", () => {
  const p = memberPlanFrom(info([1, 1, 1], [1, 2, 3]));
  assert.equal(p.appliedThreshold, 2);
  assert.equal(p.reachable, true);
  assert.deepEqual(codes(p), ["classic-member-threshold"]);
  assert.match(p.lines.join("\n"), /the medium threshold \(2\) applies/);
  assert.match(p.lines.join("\n"), /2 of its keys are needed/);
  assert.match(p.lines.join("\n"), /no approval from the smart treasury/);
  assert.equal(p.signers.length, 3);
});

test("keys that cannot reach the medium threshold are critical", () => {
  const p = memberPlanFrom(info([1, 1], [1, 3, 3]));
  assert.equal(p.reachable, false);
  assert.equal(p.findings[0]?.code, "classic-member-unreachable");
  assert.equal(p.findings[0]?.severity, "critical");
  // Weight held by a hash signer is not a key and cannot approve.
  const h = memberPlanFrom(
    info([1], [1, 2, 2], [{ key: "ab".repeat(32), weight: 5, type: "sha256_hash" }]),
  );
  assert.equal(h.reachable, false);
});

test("losing one key breaks the member: a warning; one key alone decides: a warning", () => {
  const two = memberPlanFrom(info([1, 1], [1, 2, 2]));
  assert.ok(codes(two).includes("classic-member-one-key-loss"));
  assert.equal(
    two.findings.find((f) => f.code === "classic-member-one-key-loss")?.severity,
    "warning",
  );
  const heavy = memberPlanFrom(info([5, 1, 1], [1, 2, 3]));
  assert.ok(codes(heavy).includes("classic-member-one-key-decides"));
  assert.ok(codes(heavy).includes("classic-member-one-key-loss") === false);
});

test("a single-key classic account is allowed and noted", () => {
  const p = memberPlanFrom(info([1], [0, 0, 0]));
  assert.equal(p.reachable, true);
  assert.ok(codes(p).includes("classic-member-single-key"));
  assert.ok(codes(p).includes("classic-member-zero-threshold"));
  assert.ok(!p.findings.some((f) => f.severity === "critical"));
});

function facts(over: Partial<ClassicMemberFacts> = {}): ClassicMemberFacts {
  const i = info([1, 1, 1], [1, 2, 2]);
  return {
    info: i,
    record: {
      balances: [
        { asset_type: "native", balance: "120.0000000" },
        { asset_type: "credit_alphanum4", asset_code: "USD", balance: "5.0000000" },
        { asset_type: "credit_alphanum4", asset_code: "EUR", balance: "0.0000000" },
        { asset_type: "liquidity_pool_shares", balance: "1.0000000" },
      ],
      data_attr: { a: "x", b: "y" },
      flags: { auth_required: true, auth_clawback_enabled: true },
      home_domain: "example.org",
      sponsor_id: G(),
      num_sponsoring: 2,
      num_sponsored: 1,
    },
    offers: { count: 3, capped: false },
    claimable: { count: 1, capped: false },
    transactions: { count: 200, capped: true },
    ...over,
  };
}

test("the carry-over report covers every item with counts from the account record", () => {
  const f = facts();
  const r = carryOverFrom(f);
  const by = Object.fromEntries(r.cannotCarry.map((c) => [c.item, c]));
  assert.deepEqual(Object.keys(by), [
    "transaction history",
    "open offers",
    "trustlines",
    "data entries",
    "sponsorships",
    "claimable balances",
    "account flags",
    "home domain",
    "sequence-number proposals",
    "balances",
  ]);
  assert.equal(by["transaction history"]?.count, 200);
  assert.match(by["transaction history"]?.detail ?? "", /200 or more/);
  assert.equal(by["open offers"]?.count, 3);
  assert.equal(by.trustlines?.count, 3);
  assert.equal(by["data entries"]?.count, 2);
  assert.equal(by.sponsorships?.count, 4);
  assert.match(
    by.sponsorships?.detail ?? "",
    /2 reserves this account sponsors for others, 1 reserve sponsored/,
  );
  assert.equal(by["claimable balances"]?.count, 1);
  assert.doesNotMatch(by["claimable balances"]?.detail ?? "", /Only this account/);
  assert.match(
    by["claimable balances"]?.detail ?? "",
    /other claimants can be claimed by them too/,
  );
  // a count that stopped at the page limit says so in the data, not only in the words
  assert.deepEqual(
    r.cannotCarry.filter((c) => c.capped).map((c) => c.item),
    ["transaction history"],
  );
  assert.equal(by["account flags"]?.count, 2);
  assert.match(by["account flags"]?.detail ?? "", /authorization required, clawback enabled/);
  assert.equal(by["home domain"]?.count, 1);
  assert.equal(by.balances?.count, 3);
  assert.match(r.lines.join("\n"), /Nothing moves: the old account stays as the member container/);
  assert.match(r.stays.join("\n"), new RegExp(f.info.id));
  assert.match(r.stays.join("\n"), /remains the member container/);
});

test("an empty account reports none of each", () => {
  const f = facts({
    record: { balances: [{ asset_type: "native", balance: "10.0000000" }] },
    offers: { count: 0, capped: false },
    claimable: { count: 0, capped: false },
    transactions: { count: 4, capped: false },
  });
  const r = carryOverFrom(f);
  const counts = r.cannotCarry.map((c) => c.count);
  assert.deepEqual(counts, [4, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
  assert.match(r.cannotCarry[0]?.detail ?? "", /^4 transactions/);
  assert.match(r.cannotCarry[6]?.detail ?? "", /No authorization or clawback flags/);
});
