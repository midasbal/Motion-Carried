import assert from "node:assert/strict";
import { test } from "node:test";
import {
  actionChallenge,
  actionProofFromAssertion,
  approvalFromAssertion,
  bookMessage,
  checkMessageProof,
  externalSigner,
  messageChallenge,
  proofFromAssertion,
  type SmartProposal,
  signerId,
  TESTNET_CONTRACTS,
  verifySmartProposal,
  webAuthnKeyData,
  webhookMessage,
  webhookUrlDigest,
} from "@motion-carried/core";
import { T0 } from "./test-support/fixtures.js";
import { makePasskey, PASSKEY_SITE } from "./test-support/passkey.js";
import { call, setup } from "./test-support/testkit.js";

const EVIL = "https://evil.example";
const verifier = TESTNET_CONTRACTS.webauthnVerifier;

/** A treasury with one passkey signer, a proposal it approved from the product's own site. */
async function passkeyTreasury() {
  const t = setup();
  const passkey = makePasskey();
  const rule = t.world.chain.smart.rules[0];
  assert.ok(rule);
  const ref = externalSigner(verifier, webAuthnKeyData(passkey.publicKey65, passkey.credentialId));
  t.world.chain.smart = {
    ...t.world.chain.smart,
    rules: [
      { ...rule, signers: [...rule.signers, ref], signerIds: [...(rule.signerIds ?? []), 99] },
    ],
  };
  const a = t.world.keys[0];
  assert.ok(a);
  const { proposal, draft } = t.world.smartDraft();
  await call(t.pool, "POST", "/v1/proposals", { draft, proof: t.world.proof(proposal, a) });
  const passkeyId = signerId(ref);
  const key = { publicKey65: passkey.publicKey65, credentialId: passkey.credentialId };
  const session = {
    signer: passkeyId,
    approvals: await Promise.all(
      proposal.chunks.map(async (c) => ({
        scheme: "smart" as const,
        approval: await approvalFromAssertion(
          c.signable as SmartProposal,
          [key],
          verifier,
          {
            credentialId: passkey.credentialId,
            ...passkey.answer(verifySmartProposal(c.signable as SmartProposal).digest),
          },
          { rpId: "motion-carried.vercel.app", origin: PASSKEY_SITE },
        ),
      })),
    ),
  };
  const posted = await call(t.pool, "POST", `/v1/proposals/${proposal.id}/approvals`, { session });
  assert.equal(posted.status, 200, JSON.stringify(posted.json));
  return { ...t, passkey, key, passkeyId, proposal };
}

test("a passkey proof made on a site the pool does not trust is refused for cancel and withdraw, and one made on the product's site is accepted", async () => {
  const t = await passkeyTreasury();
  const id = {
    id: t.proposal.id,
    network: "testnet" as const,
    treasury: t.proposal.treasury,
    at: T0,
  };
  const proofFrom = (kind: "cancel" | "withdraw", from: string) =>
    actionProofFromAssertion(
      kind,
      id,
      t.key,
      verifier,
      t.passkey.answer(actionChallenge(kind, id), from),
    );

  const evilWithdraw = await call(t.pool, "POST", `/v1/proposals/${t.proposal.id}/withdraw`, {
    signer: t.passkeyId,
    at: T0,
    proof: await proofFrom("withdraw", EVIL),
  });
  assert.equal(evilWithdraw.status, 401, JSON.stringify(evilWithdraw.json));
  assert.match(evilWithdraw.json.error.message, /site|origin/i);
  const evilCancel = await call(t.pool, "POST", `/v1/proposals/${t.proposal.id}/cancel`, {
    at: T0,
    proof: await proofFrom("cancel", EVIL),
  });
  assert.equal(evilCancel.status, 401, JSON.stringify(evilCancel.json));

  const stillThere = await call(t.pool, "GET", `/v1/proposals/${t.proposal.id}`);
  assert.equal(stillThere.json.proposal.approvals.length, 1, "nothing was withdrawn or cancelled");
  assert.equal(stillThere.json.proposal.status, "collecting");

  const good = await call(t.pool, "POST", `/v1/proposals/${t.proposal.id}/withdraw`, {
    signer: t.passkeyId,
    at: T0,
    proof: await proofFrom("withdraw", PASSKEY_SITE),
  });
  assert.equal(good.status, 200, JSON.stringify(good.json));
});

test("a passkey proof from an untrusted site is refused for a webhook registration and by the check the books route uses", async () => {
  const t = await passkeyTreasury();
  const treasury = t.proposal.treasury;
  const url = "https://hooks.example.com/x";
  const message = webhookMessage("register", {
    network: "testnet",
    treasury,
    target: webhookUrlDigest(url),
    at: T0,
  });
  const proofFrom = (from: string) =>
    proofFromAssertion(message, t.key, verifier, t.passkey.answer(messageChallenge(message), from));
  const refused = await call(t.pool, "POST", `/v1/treasuries/${treasury}/webhooks`, {
    url,
    format: "json",
    at: T0,
    proof: await proofFrom(EVIL),
  });
  assert.equal(refused.status, 401, JSON.stringify(refused.json));
  assert.equal(
    (await call(t.pool, "GET", `/v1/treasuries/${treasury}/webhooks`)).json.items.length,
    0,
  );
  // The books route takes the same kind of proof and checks it with the same helper and list.
  const bookText = bookMessage({
    network: "testnet",
    treasury,
    fromLedger: 0,
    creationTx: undefined,
    at: T0,
  });
  const evilBook = await proofFromAssertion(
    bookText,
    t.key,
    verifier,
    t.passkey.answer(messageChallenge(bookText), EVIL),
  );
  const origins = { origins: ["https://motion-carried.vercel.app"] };
  assert.equal((await checkMessageProof(bookText, evilBook, origins)).ok, false);
  assert.equal(
    (await checkMessageProof(bookText, evilBook)).ok,
    true,
    "without an origin list nothing is checked",
  );
});
