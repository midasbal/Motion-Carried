import assert from "node:assert/strict";
import { test } from "node:test";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import {
  isKnownBatchWasm,
  knownVerifierWasm,
  PINNED_TESTNET_CONTRACTS,
  pinnedContract,
} from "./registry.js";

test("shared policies and verifiers are pinned by role, and anything else is unknown", () => {
  assert.equal(PINNED_TESTNET_CONTRACTS.length, 5);
  assert.match(knownVerifierWasm(TESTNET_CONTRACTS.webauthnVerifier) ?? "", /^[0-9a-f]{64}$/);
  assert.equal(pinnedContract(TESTNET_CONTRACTS.spendingLimitPolicy)?.role, "policy");
  // A policy is not a verifier, and an unlisted address is not trusted either way.
  assert.equal(knownVerifierWasm(TESTNET_CONTRACTS.thresholdPolicy), undefined);
  assert.equal(knownVerifierWasm(TESTNET_CONTRACTS.nativeAsset), undefined);
  assert.equal(pinnedContract(TESTNET_CONTRACTS.nativeAsset), undefined);
  for (const c of PINNED_TESTNET_CONTRACTS) assert.match(c.source, /2026-12-18/);
});

test("a batch contract is trusted only when its wasm hash is the reviewed build", () => {
  assert.equal(
    isKnownBatchWasm("0117AD899CF91D63CC308FAC7907771BBDA6F9EDC62A37B264331A9153F84A5F"),
    true,
  );
  assert.equal(isKnownBatchWasm("00".repeat(32)), false);
});
