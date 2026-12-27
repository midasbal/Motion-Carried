import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import { bootstrapHeldOutside, type RuleView } from "./rules.js";
import type { SignerRef } from "./signers.js";

const setupKey: SignerRef = {
  kind: "external",
  verifier: TESTNET_CONTRACTS.ed25519Verifier,
  keyData: Keypair.random().rawPublicKey(),
};
const passkey = (n: number): SignerRef => ({
  kind: "external",
  verifier: TESTNET_CONTRACTS.webauthnVerifier,
  keyData: Uint8Array.from([4, ...new Array(64).fill(n)]),
});
const rule = (id: number, signers: SignerRef[], scope: "default" | "call" = "default") =>
  ({
    id,
    name: id === 0 ? "setup" : "governance",
    scope: scope === "default" ? { kind: "default" } : { kind: "call", contract: "C" },
    validUntil: null,
    signers,
    policies: [],
  }) as unknown as RuleView;

test("rule 0 held by a key outside the team's rules is found; held by the team's own signers, absent, or not a Default rule, it is not", () => {
  const team = [passkey(1), passkey(2), passkey(3)];
  const found = bootstrapHeldOutside([rule(0, [setupKey]), rule(1, team)]);
  assert.equal(found?.holders.length, 1);
  assert.equal(found?.rule.id, 0);
  // A key that also signs for a rule of the team is the team's own.
  assert.equal(bootstrapHeldOutside([rule(0, [team[0] as SignerRef]), rule(1, team)]), undefined);
  assert.equal(bootstrapHeldOutside([rule(1, team)]), undefined);
  assert.equal(bootstrapHeldOutside([rule(0, [setupKey], "call"), rule(1, team)]), undefined);
  // Only the signer outside the team is named.
  assert.equal(
    bootstrapHeldOutside([rule(0, [setupKey, team[0] as SignerRef]), rule(1, team)])?.holders
      .length,
    1,
  );
});
