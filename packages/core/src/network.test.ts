import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assertSigningAllowed,
  MAINNET,
  type NetworkConfig,
  signingNetwork,
  TESTNET,
} from "./network.js";

test("signing is decided by the network passphrase, not by the name", () => {
  assert.doesNotThrow(() => assertSigningAllowed(TESTNET));
  assert.throws(() => assertSigningAllowed(MAINNET), /only reads from mainnet/);
  // A config that wears the testnet label but carries the public passphrase is still mainnet.
  const mislabeled: NetworkConfig = { ...MAINNET, name: "testnet" };
  assert.throws(() => assertSigningAllowed(mislabeled), /only reads from mainnet/);
  // A config named mainnet that carries the test passphrase is the test network.
  assert.doesNotThrow(() => assertSigningAllowed({ ...TESTNET, name: "mainnet" }));
  // Any other passphrase is refused.
  assert.throws(
    () => assertSigningAllowed({ ...TESTNET, passphrase: "Some Private Network ; 2026" }),
    /not the test network's/,
  );
  assert.equal(signingNetwork("testnet"), TESTNET);
  assert.throws(() => signingNetwork("mainnet"), /only reads from mainnet/);
  assert.throws(() => signingNetwork("elsewhere"), /Unknown network/);
});
