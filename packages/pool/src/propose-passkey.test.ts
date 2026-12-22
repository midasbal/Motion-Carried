import assert from "node:assert/strict";
import { test } from "node:test";
import {
  draftOf,
  externalSigner,
  newProposal,
  type ProposerProof,
  proposerChallenge,
  proposerProofFromAssertion,
  signerId,
  TESTNET_CONTRACTS,
  webAuthnKeyData,
} from "@motion-carried/core";
import { T0 } from "./test-support/fixtures.js";
import { makePasskey, PASSKEY_SITE } from "./test-support/passkey.js";
import { call, setup } from "./test-support/testkit.js";

const verifier = TESTNET_CONTRACTS.webauthnVerifier;
const EVIL = "https://evil.example";

/** A treasury whose first rule lists one passkey, and a proposal that passkey is named as creating. */
function passkeyProposal(listed: boolean) {
  const t = setup();
  const passkey = makePasskey();
  const ref = externalSigner(verifier, webAuthnKeyData(passkey.publicKey65, passkey.credentialId));
  const rule = t.world.chain.smart.rules[0];
  assert.ok(rule);
  if (listed) {
    t.world.chain.smart = {
      ...t.world.chain.smart,
      rules: [
        { ...rule, signers: [...rule.signers, ref], signerIds: [...(rule.signerIds ?? []), 99] },
      ],
    };
  }
  const id = signerId(ref);
  const proposal = newProposal({
    kind: "smart",
    network: "testnet",
    creator: id,
    createdAt: T0,
    chunks: [t.world.smartChunk],
    label: "from a passkey",
  });
  const key = { publicKey65: passkey.publicKey65, credentialId: passkey.credentialId };
  const prove = (p = proposal, from: string = PASSKEY_SITE) =>
    proposerProofFromAssertion(p, key, verifier, passkey.answer(proposerChallenge(p), from));
  return { ...t, passkey, proposal, id, prove };
}

const create = (t: ReturnType<typeof passkeyProposal>, proof: ProposerProof) =>
  call(t.pool, "POST", "/v1/proposals", { draft: draftOf(t.proposal), proof });

test("a listed passkey creates a proposal with a proof over the proposal's own message, and it is the creator", async () => {
  const t = passkeyProposal(true);
  const res = await create(t, await t.prove());
  assert.equal(res.status, 201, JSON.stringify(res.json));
  assert.equal(res.json.proposal.creator, t.id);
  assert.equal(res.json.proof.kind, "webauthn");
  assert.equal(res.json.proposal.approvals.length, 0, "proposing is not approving");
});

test("a passkey that is no signer of the rules the proposal uses is refused", async () => {
  const t = passkeyProposal(false);
  const res = await create(t, await t.prove());
  assert.equal(res.status, 403, JSON.stringify(res.json));
  assert.equal(res.json.error.code, "not_a_signer");
});

test("a passkey proof made for another proposal, on another site, or by another passkey is refused", async () => {
  const t = passkeyProposal(true);
  const other = newProposal({
    kind: "smart",
    network: "testnet",
    creator: t.id,
    createdAt: T0 + 1,
    chunks: [t.world.smartChunk],
    label: "another",
  });
  const forOther = await create(t, await t.prove(other));
  assert.equal(forOther.status, 401, JSON.stringify(forOther.json));
  assert.equal(forOther.json.error.code, "proof_invalid");

  const evil = await create(t, await t.prove(t.proposal, EVIL));
  assert.equal(evil.status, 401, JSON.stringify(evil.json));
  assert.match(evil.json.error.message, /site|origin/i);

  const mine = (await t.prove()) as ProposerProof & { keyData: string };
  const notTheCreator = await create(t, { ...mine, keyData: `${mine.keyData}00` } as ProposerProof);
  assert.equal(notTheCreator.status, 401, JSON.stringify(notTheCreator.json));

  const unknownVerifier = await create(t, {
    ...mine,
    verifier: TESTNET_CONTRACTS.ed25519Verifier,
  } as ProposerProof);
  assert.notEqual(unknownVerifier.status, 201);

  const list = await call(t.pool, "GET", `/v1/proposals?treasury=${t.proposal.treasury}`);
  assert.equal(list.json.items.length, 0, "nothing was stored");
});
