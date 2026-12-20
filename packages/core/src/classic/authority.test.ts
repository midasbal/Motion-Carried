import assert from "node:assert/strict";
import { test } from "node:test";
import { lockoutOf, MAX_CLASSIC_SIGNERS, need, reachable } from "./authority.js";

const key = (weight: number, type = "ed25519_public_key") => ({ key: "G", weight, type });

test("a threshold of zero still needs one signature of weight above zero", () => {
  assert.equal(need(0), 1);
  assert.equal(reachable(0, 0), false);
  assert.equal(reachable(1, 0), true);
  assert.equal(reachable(3, 3), true);
  assert.equal(reachable(2, 3), false);
});

test("the lockout of an account says which thresholds could never be met", () => {
  const zero = { low: 0, medium: 0, high: 0 };
  assert.deepEqual(lockoutOf([key(0)], zero), {
    total: 0,
    payments: true,
    signers: true,
    low: true,
  });
  assert.deepEqual(lockoutOf([key(1)], zero), {
    total: 1,
    payments: false,
    signers: false,
    low: false,
  });
  const mixed = lockoutOf([key(2), key(9, "sha256_hash")], { low: 1, medium: 2, high: 3 });
  assert.equal(mixed.total, 2, "a hash signer cannot approve a transaction, so it adds nothing");
  assert.equal(mixed.payments, false);
  assert.equal(mixed.signers, true);
});

test("the signer limit is the ledger's, twenty besides the account's own key", () => {
  assert.equal(MAX_CLASSIC_SIGNERS, 20);
});
