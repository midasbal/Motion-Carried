import assert from "node:assert/strict";
import { test } from "node:test";
import { type PoolProposal, signProposer } from "@motion-carried/core";
import type { Keypair } from "@stellar/stellar-sdk";
import { pageOfProposal } from "./proposal.js";
import { CLASSIC_REFERENCE_PROPOSALS_LINE, CLASSIC_REFERENCE_TREASURY } from "./reference.js";
import { ACCOUNT, classicTreasury, fakePool, testApp } from "./test-support.js";
import { booksHeadline, loadEvents, loadOpenProposals, loadProposalList } from "./treasury.js";

const listItem = (id: string, treasury: string, status: string, number: number) => ({
  id,
  kind: "classic",
  status,
  treasury,
  network: "testnet",
  creator: "G",
  createdAt: number,
  expiry: { kind: "none" },
  purpose: {},
  chunks: 1,
  executed: status === "executed" ? 1 : 0,
  approvers: 0,
  version: 1,
  number,
});

test("a treasury's proposals are listed one line each: open first, then the others, each with the sentence its own page leads with", async () => {
  const { proposal, horizon, signers } = classicTreasury();
  const honest = {
    proposal,
    proof: signProposer(proposal, signers[0] as Keypair),
    version: 1,
    serverTime: 1000,
    number: 2,
  };
  const gone = "cd".repeat(32);
  const app = testApp(
    fakePool({
      [`/v1/proposals/${proposal.id}`]: honest,
      "/v1/proposals?": {
        items: [
          listItem(gone, proposal.treasury, "executed", 1),
          listItem(proposal.id, proposal.treasury, "collecting", 2),
        ],
      },
    }),
    { horizon },
  );
  const out = await loadProposalList(app, proposal.treasury);
  assert.equal(out.rows.length, 2);
  const [first, second] = out.rows;
  assert.equal(first?.id, proposal.id, "the open proposal comes first");
  assert.equal(first?.number, 2);
  assert.equal(first?.open, true);
  const page = await pageOfProposal(app, honest as unknown as PoolProposal, "a test");
  assert.equal(first?.sentence, page.sentences[0], "the sentence is the proposal page's own");
  assert.match(first?.sentence ?? "", /^Send 5 XLM to /);
  assert.equal(first?.status, page.status);
  assert.equal(second?.id, gone, "the executed one is listed too");
  assert.equal(second?.open, false);
  assert.equal(second?.status, "executed");
  assert.match(second?.sentence ?? "", /^Could not be read here: /);
  assert.equal(out.cut, false);
  assert.equal(out.empty, undefined);
});

test("the classic reference, which the hosted pool never held, says where its payouts are and asks the pool for nothing", async () => {
  const pool = fakePool({});
  const app = testApp(pool);
  for (const out of [
    await loadProposalList(app, CLASSIC_REFERENCE_TREASURY),
    await loadOpenProposals(app, CLASSIC_REFERENCE_TREASURY),
  ]) {
    assert.deepEqual(out.rows, []);
    assert.equal(out.empty, CLASSIC_REFERENCE_PROPOSALS_LINE);
  }
  assert.equal(pool.calls.length, 0);
  assert.doesNotMatch(CLASSIC_REFERENCE_PROPOSALS_LINE, /read token|[\u2013\u2014]/);
});

test("a treasury with no proposals says so, with the pointer to the tokens page", async () => {
  const app = testApp(fakePool({ "/v1/proposals?": { items: [] } }));
  const out = await loadProposalList(app, ACCOUNT);
  assert.deepEqual(out.rows, []);
  assert.match(out.empty ?? "", /^No proposals\. .*Private treasuries page/);
});

test("no open proposals points to the tokens page, since an unknown and a private treasury answer alike", async () => {
  const app = testApp(fakePool({ "/v1/proposals?": { items: [] } }));
  const out = await loadOpenProposals(app, ACCOUNT);
  assert.deepEqual(out.rows, []);
  assert.match(out.empty ?? "", /Private treasuries page/);
});

test("events are shown through plain text and an empty list says the same", async () => {
  const events = {
    items: [
      {
        seq: 3,
        id: "a".repeat(32),
        type: "proposal.created",
        network: "testnet",
        treasury: ACCOUNT,
        proposal: "b".repeat(64),
        short: "bbbbbbbb\u202e",
        at: 0,
      },
    ],
  };
  const app = testApp(fakePool({ [`/v1/treasuries/${ACCOUNT}/events`]: events }));
  const out = await loadEvents(app, ACCOUNT);
  assert.equal(out.rows[0]?.type, "proposal.created");
  assert.ok(!out.rows[0]?.text.includes("\u202e"));
  const none = await loadEvents(
    testApp(fakePool({ [`/v1/treasuries/${ACCOUNT}/events`]: { items: [] } })),
    ACCOUNT,
  );
  assert.match(none.empty ?? "", /Private treasuries page/);
});

test("the books headline says what could not be checked when the opening is the pool's word, and only then", () => {
  const proved = { proven: true } as const;
  const plainHeadline = booksHeadline({
    ...proved,
    opening: { kind: "creation", ledger: 5 } as never,
  });
  assert.match(plainHeadline, /^Proved: every asset listed adds up/);
  const pooled = booksHeadline({
    ...proved,
    opening: { kind: "creation", ledger: 5, fromPool: true } as never,
  });
  assert.match(pooled, /^Proved against the chain, except one fact it can no longer check/);
  assert.match(pooled, /pool's word/);
  assert.match(pooled, /about seven days/);
  assert.match(
    booksHeadline({ proven: false, opening: { kind: "unknown" } as never }),
    /cannot be proved because the history is incomplete/,
  );
});
