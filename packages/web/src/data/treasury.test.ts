import assert from "node:assert/strict";
import { test } from "node:test";
import { ACCOUNT, fakePool, testApp } from "./test-support.js";
import { loadEvents, loadOpenProposals } from "./treasury.js";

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
