import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import { approverName } from "./approver.js";
import { passkeyFingerprint } from "./passkey-signer.js";
import { delegatedSigner, externalSigner, signerId } from "./signers.js";

test("an approver reads as a person can read it, and an unknown one stays as it is", () => {
  const kp = Keypair.random();
  const g = kp.publicKey();
  const names = (address: string) => (address === g ? "ann" : undefined);

  const ed = signerId(externalSigner(TESTNET_CONTRACTS.ed25519Verifier, kp.rawPublicKey()));
  assert.equal(approverName(ed), g);
  assert.equal(approverName(ed, names), `${g} (ann)`);
  assert.equal(approverName(g, names), `${g} (ann)`);
  assert.equal(approverName(signerId(delegatedSigner(g))), g);

  const passkey = new Uint8Array(65 + 16).fill(7);
  passkey[0] = 0x04;
  const pk = signerId(externalSigner(TESTNET_CONTRACTS.webauthnVerifier, passkey));
  assert.equal(approverName(pk, names), `passkey ${passkeyFingerprint(passkey)}`);

  const other = signerId(externalSigner(TESTNET_CONTRACTS.thresholdPolicy, kp.rawPublicKey()));
  assert.equal(approverName(other, names), other);
  assert.equal(approverName("something else"), "something else");
});
