import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, Keypair, xdr } from "@stellar/stellar-sdk";
import { loadFixture, proposalFromFixture } from "../fixtures.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import {
  type Approval,
  assembleAuthEntries,
  type DelegatedApproval,
  signDelegated,
  signEd25519,
  verifyApproval,
} from "./approvals.js";
import { addressCredentials, summarizeContexts } from "./proposal.js";

const VERIFIER = TESTNET_CONTRACTS.ed25519Verifier;

interface EdFixture {
  signatures: { publicKey: string; signature: string }[];
}

test("recorded Ed25519 signatures verify against the recomputed digest", () => {
  const { proposal } = proposalFromFixture("smart-ed25519.json");
  const fx = loadFixture<EdFixture>("smart-ed25519.json");
  for (const s of fx.signatures) {
    assert.deepEqual(verifyApproval(proposal, { kind: "ed25519", verifier: VERIFIER, ...s }), {
      valid: true,
    });
  }
  const first = fx.signatures[0];
  assert.ok(first);
  const flipped = first.signature.replace(/^../, (h) => (h === "ff" ? "00" : "ff"));
  assert.equal(
    verifyApproval(proposal, {
      kind: "ed25519",
      verifier: VERIFIER,
      publicKey: first.publicKey,
      signature: flipped,
    }).valid,
    false,
  );
});

test("a fresh key signs the digest it derives itself", () => {
  const { proposal } = proposalFromFixture("smart-ed25519.json");
  const kp = Keypair.random();
  const a = signEd25519(proposal, kp, VERIFIER);
  assert.equal(verifyApproval(proposal, a).valid, true);
  assert.throws(
    () => signEd25519({ ...proposal, digest: "00".repeat(32) }, kp, VERIFIER),
    /digest/,
  );
});

test("the signed account entry carries the AuthPayload with every signer", async () => {
  const { proposal } = proposalFromFixture("smart-ed25519.json");
  const fx = loadFixture<EdFixture>("smart-ed25519.json");
  const approvals: Approval[] = fx.signatures.map((s) => ({
    kind: "ed25519",
    verifier: VERIFIER,
    ...s,
  }));
  const entries = await assembleAuthEntries(proposal, approvals);
  assert.equal(entries.length, 1);
  const cred = addressCredentials(entries[0] as xdr.SorobanAuthorizationEntry);
  assert.ok(cred);
  assert.equal(cred.signature.type, "scvMap");
  assert.equal(Address.fromScAddress(cred.address).toString(), proposal.account);
  await assert.rejects(
    () => assembleAuthEntries(proposal, [approvals[0] as Approval, approvals[0] as Approval]),
    /twice/,
  );
});

test("recorded delegated approvals verify, and a changed address or proposal is refused", () => {
  const { proposal } = proposalFromFixture("smart-delegated.json");
  const fx = loadFixture<{ signedNested: string[] }>("smart-delegated.json");
  for (const entry of fx.signedNested) {
    const e = xdr.SorobanAuthorizationEntry.fromXDR(Buffer.from(entry, "base64"));
    const cred = addressCredentials(e);
    assert.ok(cred);
    const address = Address.fromScAddress(cred.address).toString();
    const a: DelegatedApproval = { kind: "delegated", address, entry };
    assert.deepEqual(verifyApproval(proposal, a), { valid: true });
    assert.equal(
      verifyApproval(proposal, { ...a, address: Keypair.random().publicKey() }).valid,
      false,
    );
    assert.equal(summarizeContexts(e)[0]?.function, "__check_auth");
  }
  const other = proposalFromFixture("smart-ed25519.json").proposal;
  const sample = fx.signedNested[0] as string;
  const addr = Address.fromScAddress(
    addressCredentials(xdr.SorobanAuthorizationEntry.fromXDR(Buffer.from(sample, "base64")))
      ?.address as xdr.ScAddress,
  ).toString();
  assert.equal(
    verifyApproval(other, { kind: "delegated", address: addr, entry: sample }).valid,
    false,
  );
});

test("a delegate signs a nested entry with its own key", async () => {
  const { proposal } = proposalFromFixture("smart-delegated.json");
  const kp = Keypair.random();
  const a = await signDelegated(proposal, kp);
  assert.equal(a.address, kp.publicKey());
  assert.deepEqual(verifyApproval(proposal, a), { valid: true });
  const entries = await assembleAuthEntries(proposal, [a]);
  assert.equal(entries.length, 2);
});
