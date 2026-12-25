import assert from "node:assert/strict";
import { test } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import { ruleUnusable } from "./decode-governance.js";
import type { RuleView } from "./rules.js";
import { delegatedSigner, externalSigner, type SignerRef } from "./signers.js";

const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 1));
const UNREVIEWED = StrKey.encodeContract(Buffer.alloc(32, 9));
const person = delegatedSigner(StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 2)));
const itself = delegatedSigner(ACCOUNT);
const behindUnreviewed = externalSigner(UNREVIEWED, new Uint8Array(32).fill(7));
const passkey = externalSigner(TESTNET_CONTRACTS.webauthnVerifier, new Uint8Array(65).fill(4));

const rule = (signers: SignerRef[]): RuleView => ({
  id: 1,
  name: "governance",
  scope: { kind: "call", contract: ACCOUNT },
  validUntil: null,
  signers,
  policies: [],
});

test("a governance rule held only by the treasury itself, or only behind verifiers nobody has reviewed, counts as unusable", () => {
  assert.match(ruleUnusable(rule([itself]), undefined, ACCOUNT) ?? "", /treasury itself/);
  assert.match(
    ruleUnusable(rule([behindUnreviewed]), undefined, ACCOUNT) ?? "",
    /none of its signers can be shown/,
  );
  assert.match(
    ruleUnusable(rule([itself, behindUnreviewed]), undefined, ACCOUNT) ?? "",
    /none of its signers can be shown/,
  );
});

test("one signer that can act keeps the rule usable, and the judgement is for governance only", () => {
  assert.equal(ruleUnusable(rule([itself, person]), undefined, ACCOUNT), undefined);
  assert.equal(ruleUnusable(rule([behindUnreviewed, passkey]), undefined, ACCOUNT), undefined);
  // The same rule judged as a payout rule (no governing account named) is left as it was.
  assert.equal(ruleUnusable(rule([itself]), undefined), undefined);
  assert.equal(ruleUnusable(rule([behindUnreviewed]), undefined), undefined);
});
