import assert from "node:assert/strict";
import { test } from "node:test";
import { ACCOUNT, fakePool, testApp } from "./test-support.js";
import { booksHeadline, loadEvents, loadOpenProposals } from "./treasury.js";

test("no open proposals points to the tokens page, since an unknown and a private treasury answer alike", async () => {
  const app = testApp(fakePool({ "/v1/proposals?": { items: [] } }));
  const out = await loadOpenProposals(app, ACCOUNT);
  assert.deepEqual(out.rows, []);
  assert.match(out.empty ?? "", /Read tokens page/);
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
  assert.match(none.empty ?? "", /Read tokens page/);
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
