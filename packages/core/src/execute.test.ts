import assert from "node:assert/strict";
import { test } from "node:test";
import { isReadyToSubmit, RESOURCE_FEE_MARGIN_PERCENT, ReadyToSubmit } from "./accounts/execute.js";
import {
  assertSigningAllowed,
  MAINNET,
  networkByName,
  networkByPassphrase,
  TESTNET,
} from "./network.js";

test("a submittable value cannot be constructed outside prepareExecution", () => {
  const Ctor = ReadyToSubmit as unknown as new (token: unknown, parts: unknown) => ReadyToSubmit;
  assert.throws(() => new Ctor(Symbol("forged"), {}), /prepareExecution/);
  assert.throws(() => new Ctor(undefined, {}), /prepareExecution/);
  assert.equal(isReadyToSubmit({ mode: "enforce" }), false);
  assert.equal(isReadyToSubmit(null), false);
  assert.equal(RESOURCE_FEE_MARGIN_PERCENT, 20);
});

test("signing is allowed on testnet only", () => {
  assert.doesNotThrow(() => assertSigningAllowed(TESTNET));
  assert.throws(() => assertSigningAllowed(MAINNET), /only reads from mainnet/);
  assert.equal(networkByName("testnet"), TESTNET);
  assert.throws(() => networkByName("devnet"), /Unknown network/);
  assert.equal(networkByPassphrase(MAINNET.passphrase), MAINNET);
  assert.throws(() => networkByPassphrase("other"), /Unknown/);
});
