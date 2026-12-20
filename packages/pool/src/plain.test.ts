import assert from "node:assert/strict";
import { test } from "node:test";
import { hasControls, type PoolEvent } from "@motion-carried/core";
import { atomFeed } from "./atom.js";
import { headline, sentence } from "./messages.js";
import { call, setup } from "./test-support/testkit.js";

test("a label with control characters or direction overrides is refused at create, with a plain message", async () => {
  const { world, pool } = setup();
  const { proposal, draft } = world.smartDraft();
  const key = world.keys[0];
  assert.ok(key);
  for (const label of ["\u001b[2J\u001b[H fake decode", "pay\u202eevil", "two\nlines"]) {
    const res = await call(pool, "POST", "/v1/proposals", {
      draft: { ...draft, label },
      proof: world.proof(proposal, key),
    });
    assert.equal(res.status, 400, JSON.stringify(label));
    assert.match(res.json.error.message, /plain text on one line/);
  }
});

test("a reason from an event reaches a feed title and a message with its control characters visible, never raw", () => {
  const e = {
    id: "e1",
    seq: 1,
    at: 1_800_000_000,
    type: "proposal.invalidated",
    network: "testnet",
    treasury: `C${"A".repeat(55)}`,
    proposal: "ab".repeat(32),
    short: "abababababab",
    reason: "\u001b[2Jgone\u202e",
  } as unknown as PoolEvent;
  const text = `${headline(e)}${sentence(e)}${atomFeed("testnet", e.treasury, [e], { linkTemplate: "" })}`;
  assert.ok(!hasControls(text.replace(/\n/g, "")));
  assert.match(sentence(e), /\\u\{1b\}\[2Jgone\\u\{202e\}/);
});
