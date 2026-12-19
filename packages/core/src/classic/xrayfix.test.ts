import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import type { ClassicAccountInfo } from "./threshold.js";
import { xrayAccount } from "./xray.js";
import { draftXrayFixes, fixAsGovernArgs, renderXrayFixes } from "./xrayfix.js";

const G = (): string => Keypair.random().publicKey();
const ED = "ed25519_public_key";

interface W {
  readonly key?: string;
  readonly weight: number;
  readonly type?: string;
}

function account(
  id: string,
  signers: W[],
  t: [number, number, number],
): ClassicAccountInfo & { keys: string[] } {
  const made = signers.map((w) => ({ key: w.key ?? G(), weight: w.weight, type: w.type ?? ED }));
  return {
    id,
    signers: made,
    thresholds: { low: t[0], medium: t[1], high: t[2] },
    keys: made.map((s) => s.key),
  };
}

const draft = (info: ClassicAccountInfo, exists?: Record<string, boolean>) =>
  draftXrayFixes(info, xrayAccount(info, exists));

/** The weak shape the live run uses: the account's own key at 1 next to three keys, one key can pay. */
function weak() {
  const id = G();
  return account(
    id,
    [{ key: id, weight: 1 }, { weight: 1 }, { weight: 1 }, { weight: 1 }],
    [1, 1, 2],
  );
}

test("the master key's weight is switched off, and the account left behind has no such finding", () => {
  const info = weak();
  const f = draft(info);
  const fix = f.fixes.find((x) => x.kind === "master");
  assert.ok(fix);
  assert.equal(fix.status, "ready");
  assert.equal(fix.number, 1);
  assert.equal(fix.change.masterWeight, 0);
  assert.equal(fix.change.thresholds, undefined);
  assert.deepEqual(fixAsGovernArgs(fix.change), { "master-weight": 0 });
  assert.ok(fix.plan);
  const after = xrayAccount(fix.plan.after);
  assert.ok(!after.findings.some((x) => x.code === "master-key-active"));
});

test("thresholds that let one key decide alone are raised to a strict majority of the total weight", () => {
  const info = weak();
  const f = draft(info);
  const fix = f.fixes.find((x) => x.kind === "alone");
  assert.ok(fix);
  assert.equal(fix.status, "ready");
  // total weight 4, strict majority 3: medium 1 becomes 3, and high follows to stay in order
  assert.deepEqual(fix.change.thresholds, { medium: 3, high: 3 });
  assert.match(fix.why, /strict majority of the total weight 4, which is 3/);
  assert.ok(fix.plan);
  const after = xrayAccount(fix.plan.after);
  assert.ok(!after.findings.some((x) => x.code === "single-key-controls"));
});

test("a low threshold that one signer reaches is raised, and the revocation then needs the same majority", () => {
  const info = weak();
  const fix = draft(info).fixes.find((x) => x.kind === "low");
  assert.ok(fix);
  assert.equal(fix.status, "ready");
  assert.equal(fix.change.thresholds?.low, 3);
  assert.ok(fix.plan);
  const after = xrayAccount(fix.plan.after);
  assert.ok(
    !after.findings.some((x) => x.code === "one-key-can-invalidate" && x.severity === "warning"),
  );
});

test("several fixes combine into one transaction, with thresholds worked out on the signers left", () => {
  const info = weak();
  const f = draft(info);
  assert.ok(f.all);
  assert.equal(f.all.status, "ready");
  assert.equal(f.all.number, undefined);
  // the master key goes (3 keys left, majority 2), so every threshold is 2, not 3
  assert.equal(f.all.change.masterWeight, 0);
  assert.deepEqual(f.all.change.thresholds, { low: 2, medium: 2 });
  assert.ok(f.all.plan);
  assert.equal(f.all.plan.operations.length, 1);
  assert.deepEqual(f.all.plan.after.thresholds, { low: 2, medium: 2, high: 2 });
  // what is left is the note that two signers reach the low threshold, not one
  const after = xrayAccount(f.all.plan.after);
  assert.deepEqual(
    after.findings.map((x) => `${x.severity} ${x.code}`),
    ["info one-key-can-invalidate"],
  );
});

test("a fix that would lock the account is refused, with the planner's reason, and keeps its number", () => {
  const id = G();
  // the account's own key (weight 2) alone makes payments and changes; one other key weighs 1
  const info = account(id, [{ key: id, weight: 2 }, { weight: 1 }], [1, 2, 2]);
  const f = draft(info);
  const fix = f.fixes.find((x) => x.kind === "master");
  assert.ok(fix);
  assert.equal(fix.status, "refused");
  assert.ok(typeof fix.number === "number");
  assert.match(fix.reasons.join(" "), /nobody could ever sign a payment/);
  assert.match(renderXrayFixes(f), /Refused: After this change/);
});

test("a fix that leaves one key from loss is not offered: it needs a person to add a signer first", () => {
  const id = G();
  // dropping the master key leaves two keys that must both sign
  const info = account(id, [{ key: id, weight: 1 }, { weight: 1 }, { weight: 1 }], [1, 2, 2]);
  const f = draft(info);
  assert.ok(!f.fixes.some((x) => x.kind === "master"));
  const p = f.needsPerson.find((x) => x.code === "master-key-active");
  assert.ok(p);
  assert.match(p.next, /add a signer first/);
});

test("a key whose weight reaches half of all weight cannot be fixed by thresholds: needs a person", () => {
  const info = account(G(), [{ weight: 3 }, { weight: 1 }, { weight: 1 }], [1, 2, 3]);
  const f = draft(info);
  assert.ok(!f.fixes.some((x) => x.kind === "alone"));
  assert.ok(
    f.needsPerson.some((x) => /lowering a weight is a decision about a person/.test(x.what)),
  );
});

test("a single-key account has no fix: add a signer first", () => {
  const id = G();
  const info = account(id, [{ key: id, weight: 1 }], [0, 0, 0]);
  const f = draft(info);
  assert.equal(f.fixes.length, 0);
  assert.ok(
    f.needsPerson.some((x) => x.code === "single-key-account" && /add a signer first/.test(x.next)),
  );
});

test("a high threshold the weights cannot reach is listed as refused: nobody can approve the repair", () => {
  const info = account(G(), [{ weight: 1 }, { weight: 1 }, { weight: 1 }], [1, 2, 5]);
  const f = draft(info);
  const fix = f.fixes.find((x) => x.kind === "unreachable");
  assert.ok(fix);
  assert.equal(fix.status, "refused");
  assert.match(fix.reasons.join(" "), /nobody can approve any change of signers/);
});

test("a medium threshold the weights cannot reach is lowered to a strict majority", () => {
  const info = account(G(), [{ weight: 1 }, { weight: 1 }, { weight: 1 }], [1, 5, 2]);
  const fix = draft(info).fixes.find((x) => x.kind === "unreachable");
  assert.ok(fix);
  // the planner refuses it: payments need 5 now and the signers weigh 3, so the high change is
  // authorized (2) but the account after must still pass; here it can, and medium becomes 2
  assert.equal(fix.status, "ready");
  assert.equal(fix.change.thresholds?.medium, 2);
});

test("thresholds out of order are put in order", () => {
  const info = account(G(), [{ weight: 1 }, { weight: 1 }, { weight: 1 }], [2, 1, 2]);
  const fix = draft(info).fixes.find((x) => x.kind === "order");
  assert.ok(fix);
  assert.equal(fix.status, "ready");
  assert.deepEqual(fix.change.thresholds, { medium: 2 });
});

test("a dead signer is detected from the lookup and offered as an optional removal, never in `all`", () => {
  const dead = G();
  const four = [{ key: dead, weight: 1 }, { weight: 1 }, { weight: 1 }, { weight: 1 }] as const;
  const info = account(G(), [...four], [2, 2, 2]);
  const f = draft(info, { [dead]: false });
  const fix = f.fixes.find((x) => x.kind === "dead");
  assert.ok(fix);
  assert.equal(fix.combinable, false);
  assert.deepEqual(fix.change.removeSigners, [dead]);
  assert.match(fix.why, /nobody holds that key/);
  assert.ok(f.all === undefined);
  // without the lookup the finding does not exist and no removal is offered
  assert.ok(!draft(info).fixes.some((x) => x.kind === "dead"));
  // with only three signers, removing one leaves two that must both sign: a person adds a signer first
  const three = account(G(), [{ key: dead, weight: 1 }, { weight: 1 }, { weight: 1 }], [2, 2, 2]);
  const small = draft(three, { [dead]: false });
  assert.ok(!small.fixes.some((x) => x.kind === "dead"));
  assert.ok(small.needsPerson.some((x) => /add a signer first/.test(x.next)));
});

test("hash and pre-authorized signers are named as needing a person", () => {
  const hash = "XAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const info = account(
    G(),
    [{ weight: 1 }, { weight: 1 }, { key: hash, weight: 2, type: "sha256_hash" }],
    [1, 2, 3],
  );
  const f = draft(info);
  assert.ok(
    f.needsPerson.some((x) => x.code === "hash-signer-controls" || x.code === "preimage-signer"),
  );
});

test("a clean 2 of 3 account offers nothing but the low-threshold note and no other fix", () => {
  const info = account(G(), [{ weight: 1 }, { weight: 1 }, { weight: 1 }], [1, 2, 2]);
  const f = draft(info);
  assert.deepEqual(
    f.fixes.map((x) => x.kind),
    ["low"],
  );
  assert.equal(f.fixes[0]?.change.thresholds?.low, 2);
});
