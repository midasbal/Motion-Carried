import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { InputRefused } from "../refused.js";
import { TESTNET_CONTRACTS as C } from "../testnet-contracts.js";
import { labelProblem, type PayoutEnv, policyPayeeRefusal, preparePayout } from "./prepare.js";

test("a label with a control character, a line break, a direction override or too many characters is refused before anything is read", async () => {
  for (const bad of ["a\u0007b", "two\nlines", "gone\u202Eevil", "x".repeat(10_000)]) {
    assert.ok(labelProblem(bad), JSON.stringify(bad.slice(0, 20)));
    await assert.rejects(
      preparePayout({} as PayoutEnv, {
        kind: "smart",
        treasury: "C",
        lines: [],
        creator: "G",
        label: bad,
      }),
      InputRefused,
    );
  }
  assert.equal(labelProblem("Payroll, December"), undefined);
});

test("a payee that is a policy, a verifier or the standing order policy is refused before anything is built", () => {
  const line = (to: string, n = 1) => ({ line: n, to, amount: "1", asset: "native" }) as never;
  const fine = Keypair.random().publicKey();
  assert.equal(policyPayeeRefusal([line(fine)], []), undefined);
  for (const bad of [
    C.thresholdPolicy,
    C.webauthnVerifier,
    "CD52FNCPNXNVLVORXSEAFEKERU2UPPUPCH5SFGXJAUVR2OQSAOZBZ2VM",
  ]) {
    assert.match(
      policyPayeeRefusal([line(fine), line(bad, 2)], []) ?? "",
      new RegExp(`^Line 2: ${bad} is a policy, verifier or standing order policy contract`),
    );
  }
});
