import assert from "node:assert/strict";
import { test } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import { type Finding, lintRules } from "./linter.js";
import { productContracts } from "./policy-reach.js";
import type { PolicyView, RuleView } from "./rules.js";
import { delegatedSigner, type SignerRef } from "./signers.js";
import { TESTNET_POLICIES } from "./template.js";

const contract = (n: number): string => StrKey.encodeContract(Buffer.alloc(32, n));
const key = (n: number): string => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));
const ACCOUNT = contract(1);
const TOKEN = contract(2);
const BATCH = contract(3);
const team: SignerRef[] = [1, 2, 3, 4].map((n) => delegatedSigner(key(n)));
const threshold = (n: number): PolicyView => ({
  address: TESTNET_POLICIES.threshold,
  kind: "threshold",
  threshold: n,
});
const rule = (
  id: number,
  name: string,
  scope: RuleView["scope"],
  policies: PolicyView[],
  signers: SignerRef[] = team,
): RuleView => ({ id, name, scope, validUntil: null, signers, policies });
const gov = rule(1, "governance", { kind: "call", contract: ACCOUNT }, [threshold(3)]);
const payout = rule(2, "payout XLM", { kind: "call", contract: TOKEN }, [threshold(2)]);
const batchRule = rule(3, "batch", { kind: "call", contract: BATCH }, [threshold(2)]);
const ctx = { account: ACCOUNT, batchContracts: [BATCH] };
const codes = (f: Finding[], severity?: string): string[] =>
  f.filter((x) => !severity || x.severity === severity).map((x) => x.code);

test("a rule scoped on the threshold policy with fewer approvals than governance is an error", () => {
  const weak = rule(4, "tuner", { kind: "call", contract: TESTNET_POLICIES.threshold }, [
    threshold(2),
  ]);
  const found = lintRules([gov, payout, batchRule, weak], ctx).filter(
    (f) => f.code === "rule-reaches-policy",
  );
  assert.equal(found.length, 1);
  assert.equal(found[0]?.severity, "error");
  assert.deepEqual(found[0]?.ruleIds, [4]);
  assert.match(found[0]?.message ?? "", /threshold or a spending limit directly/);
});

test("the same holds for the spending limit policy and for a verifier", () => {
  for (const target of [TESTNET_POLICIES.spendingLimit, TESTNET_CONTRACTS.webauthnVerifier]) {
    const weak = rule(4, "tuner", { kind: "call", contract: target }, [threshold(1)]);
    const f = lintRules([gov, payout, batchRule, weak], ctx);
    assert.ok(codes(f, "error").includes("rule-reaches-policy"), target);
  }
});

test("a rule on a policy contract that needs as many approvals as governance is not flagged", () => {
  const strong = rule(4, "tuner", { kind: "call", contract: TESTNET_POLICIES.threshold }, [
    threshold(3),
  ]);
  const f = lintRules([gov, payout, batchRule, strong], ctx);
  assert.ok(!codes(f).includes("rule-reaches-policy"));
});

test("a Default rule weaker than governance reaches the policies, the setup rule is left to its own finding", () => {
  const def = rule(5, "everything", { kind: "default" }, [threshold(2)]);
  assert.ok(
    codes(lintRules([gov, payout, batchRule, def], ctx), "error").includes("rule-reaches-policy"),
  );
  const setup = rule(0, "setup", { kind: "default" }, [threshold(1)]);
  const f = lintRules([setup, gov, payout, batchRule], ctx);
  assert.ok(!codes(f).includes("rule-reaches-policy"));
  assert.ok(codes(f, "error").includes("bootstrap-rule-weaker"));
});

test("a policy contract the rules themselves install counts, whatever its address", () => {
  const odd = contract(40);
  const custom = rule(6, "custom", { kind: "call", contract: TOKEN }, [
    { address: odd, kind: "unknown" },
  ]);
  const reach = rule(7, "reach", { kind: "call", contract: odd }, [threshold(1)]);
  assert.ok(productContracts([custom]).has(odd));
  assert.ok(
    codes(lintRules([gov, payout, custom, reach], ctx), "error").includes("rule-reaches-policy"),
  );
});

test("a payout rule scoped on the batch contract and on a token stays clean", () => {
  const f = lintRules([gov, payout, batchRule], ctx);
  assert.ok(!codes(f).includes("rule-reaches-policy"));
});

test("a Default or account rule with no signers, or with only unknown policies, is an unsigned rule", () => {
  const odd = { address: contract(41), kind: "unknown" as const };
  const noSigners = rule(8, "open", { kind: "default" }, [odd], []);
  assert.ok(codes(lintRules([gov, payout, noSigners], ctx), "error").includes("unsigned-default"));
  const onlyUnknown = rule(9, "unknown", { kind: "default" }, [odd]);
  assert.ok(
    codes(lintRules([gov, payout, onlyUnknown], ctx), "error").includes("unsigned-default"),
  );
  const account = rule(10, "self", { kind: "call", contract: ACCOUNT }, [odd], []);
  assert.ok(codes(lintRules([gov, payout, account], ctx), "error").includes("unsigned-default"));
  const fine = rule(11, "self", { kind: "call", contract: ACCOUNT }, [threshold(3)]);
  assert.ok(!codes(lintRules([gov, payout, fine], ctx)).includes("unsigned-default"));
});
