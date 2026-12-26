import assert from "node:assert/strict";
import { test } from "node:test";
import { type PoolProposal, signProposer } from "@motion-carried/core";
import type { Keypair } from "@stellar/stellar-sdk";
import { loadProposal, missingProposalText, pageOfProposal } from "./proposal.js";
import { classicTreasury, fakePool, ID, POOL_ERROR, TOKEN, testApp } from "./test-support.js";

test("a proposal the pool does not have is a sentence, with the pointer to the tokens page when none is held", async () => {
  const app = testApp(fakePool({ [`/v1/proposals/${ID}`]: POOL_ERROR("not_found", "no") }));
  const out = await loadProposal(app, ID);
  assert.deepEqual(out, {
    found: false,
    message:
      "No proposal has this id; if the treasury has private reads, save its read token on the Read tokens page.",
  });
});

test("with a token held the sentence no longer sends the person to the tokens page", () => {
  const app = testApp(fakePool({}));
  app.tokens.keep(
    {
      pool: "https://pool.test",
      network: "testnet",
      treasury: "CT",
      token: TOKEN,
      id: "1".repeat(16),
      issuer: "G",
      issuedAt: 1,
      expiresAt: 5000,
    },
    false,
    1000,
  );
  assert.match(missingProposalText(app), /do not open it/);
});

test("any other failure of the pool is raised, not turned into a missing proposal", async () => {
  const app = testApp(fakePool({ [`/v1/proposals/${ID}`]: POOL_ERROR("bad_request", "refused") }));
  await assert.rejects(loadProposal(app, ID), /refused/);
});

test("a proposal that nothing holds has no held reasons, and the screen text says none", async () => {
  const { proposal, horizon } = classicTreasury();
  const app = testApp(fakePool({}), { horizon });
  const page = await pageOfProposal(app, { proposal } as PoolProposal, "a test");
  assert.deepEqual(page.held, []);
  assert.doesNotMatch(page.decode, /Held:/);
});

test("a pool that answers with a proposal changed after it was made is refused by every loader that reads one, and the honest answer is accepted", async () => {
  const { proposal, horizon, signers } = classicTreasury();
  const honest = {
    proposal,
    proof: signProposer(proposal, signers[0] as Keypair),
    version: 1,
    serverTime: 1000,
  };
  const first = proposal.chunks[0];
  assert.ok(first);
  const signable = first.signable as unknown as { txXdr: string; txHash: string };
  const altered = {
    ...honest,
    proposal: {
      ...proposal,
      chunks: [{ ...first, signable: { ...signable, txHash: "00".repeat(32) } }],
    },
  };
  const serve = (body: unknown) =>
    testApp(fakePool({ [`/v1/proposals/${proposal.id}`]: body }), { horizon });
  const ok = await loadProposal(serve(honest), proposal.id);
  assert.equal(ok.found, true, "the honest answer is shown");
  const sentence = /The pool sent data that does not check out, so it was refused: /;
  await assert.rejects(loadProposal(serve(altered), proposal.id), sentence);
  const { loadApprove } = await import("./approve.js");
  const { loadExecute } = await import("./execute.js");
  const { loadLifecycle } = await import("./lifecycle.js");
  for (const [name, load] of [
    ["approve", loadApprove],
    ["execute", loadExecute],
    ["lifecycle", loadLifecycle],
  ] as const) {
    await assert.rejects(
      load(serve(altered), proposal.id),
      sentence,
      `${name} took a changed proposal`,
    );
  }
});
