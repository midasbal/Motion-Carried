import assert from "node:assert/strict";
import { test } from "node:test";
import type { rpc } from "@stellar/stellar-sdk";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import {
  isKnownBatchWasm,
  knownPolicyWasm,
  knownVerifierWasm,
  PINNED_TESTNET_CONTRACTS,
  verifyPinnedContracts,
} from "./registry.js";

test("shared policies and verifiers are pinned by role, and anything else is unknown", () => {
  assert.equal(PINNED_TESTNET_CONTRACTS.length, 5);
  assert.match(knownPolicyWasm(TESTNET_CONTRACTS.spendingLimitPolicy) ?? "", /^[0-9a-f]{64}$/);
  assert.match(knownVerifierWasm(TESTNET_CONTRACTS.webauthnVerifier) ?? "", /^[0-9a-f]{64}$/);
  // A verifier is not a policy, and an unlisted address is not trusted either way.
  assert.equal(knownPolicyWasm(TESTNET_CONTRACTS.ed25519Verifier), undefined);
  assert.equal(knownVerifierWasm(TESTNET_CONTRACTS.thresholdPolicy), undefined);
  assert.equal(knownPolicyWasm(TESTNET_CONTRACTS.nativeAsset), undefined);
  for (const c of PINNED_TESTNET_CONTRACTS) assert.match(c.source, /2026-12-18/);
});

test("a batch contract is trusted only when its wasm hash is the reviewed build", () => {
  assert.equal(
    isKnownBatchWasm("0117AD899CF91D63CC308FAC7907771BBDA6F9EDC62A37B264331A9153F84A5F"),
    true,
  );
  assert.equal(isKnownBatchWasm("00".repeat(32)), false);
});

test("verifying the pinned contracts reports a changed or unreadable one and fails closed", async () => {
  // A node whose ledger entries are not contract instances: nothing can be read, so nothing passes.
  const dark = { getLedgerEntries: async () => ({ entries: [] }) } as unknown as rpc.Server;
  const report = await verifyPinnedContracts(dark);
  assert.equal(report.ok, false);
  assert.equal(report.checks.length, PINNED_TESTNET_CONTRACTS.length);
  assert.ok(report.checks.every((c) => c.status === "unreadable"));
});
