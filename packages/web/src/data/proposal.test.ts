import assert from "node:assert/strict";
import { test } from "node:test";
import type { PoolProposal } from "@motion-carried/core";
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
