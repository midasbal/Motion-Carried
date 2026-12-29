import assert from "node:assert/strict";
import { test } from "node:test";
import { type PoolProposal, signProposer } from "@motion-carried/core";
import type { Keypair } from "@stellar/stellar-sdk";
import { loadProposal, missingProposalText, pageOfProposal, sentencesOf } from "./proposal.js";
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

test("a proposal page leads with what it does in plain sentences, one for each payment, at most three and the rest counted", () => {
  const pay = (text: string) => ({ lines: [{ kind: "payout", text, pays: {} }] });
  const decodes = (n: number) =>
    Array.from({ length: n }, (_, i) => pay(`Send ${i + 1} XLM to GD3D`)) as unknown as Parameters<
      typeof sentencesOf
    >[0];
  assert.deepEqual(sentencesOf(decodes(1)), {
    sentences: ["Send 1 XLM to GD3D"],
    moreSentences: 0,
  });
  const five = sentencesOf(decodes(5));
  assert.equal(five.sentences.length, 3);
  assert.equal(five.moreSentences, 2);
  // A chunk with neither a payment nor a change is told by its first line.
  const other = sentencesOf([
    {
      lines: [
        { kind: "call", text: "Call something" },
        { kind: "call", text: "second" },
      ],
    },
  ] as unknown as Parameters<typeof sentencesOf>[0]);
  assert.deepEqual(other.sentences, ["Call something"]);
});

test("a rule that creates a standing order leads as a standing order with its terms, and any other new rule keeps the decode's own first line", () => {
  const terms =
    "pays exactly 1500 USDC to GDQP2KPQGKIHYJGXNUIYOMHARUARCA7DJT5FO2FFOOKY3B2WSQHG4W37 (no memo id), once every 30 days (2,592,000 seconds), 12 payments in all (18000 USDC), the first from 2027-01-15 08:00 UTC.";
  const order = [
    {
      kind: "governance",
      text: 'Add a new rule named "rent-acme". Scope: only calls to the token USDC; no expiry. Approved under rule 1.',
      change: {},
    },
    { kind: "governance", text: "Signers: none" },
    { kind: "governance", text: `Policy: standing order (CABC): ${terms}` },
  ];
  const plainRule = [
    { kind: "governance", text: 'Add a new rule named "ops". Scope: any call.', change: {} },
    { kind: "governance", text: "Policy: threshold (CABC): needs 2 of 3 approvals." },
  ];
  const said = sentencesOf([{ lines: order }, { lines: plainRule }] as unknown as Parameters<
    typeof sentencesOf
  >[0]);
  assert.deepEqual(said.sentences, [
    `Add a standing order "rent-acme": ${terms}`,
    'Add a new rule named "ops". Scope: any call.',
  ]);
});
