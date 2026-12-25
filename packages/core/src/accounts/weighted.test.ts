import assert from "node:assert/strict";
import { test } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import { ruleUnusable } from "./decode-governance.js";
import { approvalsRequired, type RuleView, weightedRequirement } from "./rules.js";
import { delegatedSigner, type SignerRef } from "./signers.js";
import { TESTNET_POLICIES } from "./template.js";

const key = (n: number): string => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));
const [a, b, c, d] = [1, 2, 3, 4].map((n) => delegatedSigner(key(n))) as [
  SignerRef,
  SignerRef,
  SignerRef,
  SignerRef,
];
const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 1));

/** Four weighted signers: a heavy one of 10 and three of 1; the rule has since lost the heavy one. */
const rule = (signers: RuleView["signers"], threshold: number): RuleView => ({
  id: 3,
  name: "weighted",
  scope: { kind: "call", contract: ACCOUNT },
  validUntil: null,
  signers,
  policies: [
    {
      address: TESTNET_POLICIES.weightedThreshold,
      kind: "weighted-threshold",
      threshold,
      weights: [
        { signer: a, weight: 10 },
        { signer: b, weight: 1 },
        { signer: c, weight: 1 },
        { signer: d, weight: 1 },
      ],
    },
  ],
});

test("a weight the policy keeps for a signer the rule no longer has counts for nothing", () => {
  const w = weightedRequirement(rule([b, c, d], 5));
  assert.equal(w?.totalWeight, 3);
  assert.equal(w?.fewestSigners, null);
  assert.equal(w?.unweighted, 0);
});

test("the rule with that stale weight is unusable, and one that can still reach its weight is not", () => {
  assert.match(
    ruleUnusable(rule([b, c, d], 5), undefined) ?? "",
    /total weight of 5 .* add up to 3/,
  );
  assert.equal(ruleUnusable(rule([a, b], 5), undefined), undefined);
  assert.equal(weightedRequirement(rule([a, b], 5))?.fewestSigners, 1);
  assert.equal(approvalsRequired(rule([a, b], 5)), null);
});
