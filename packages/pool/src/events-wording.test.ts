import assert from "node:assert/strict";
import { test } from "node:test";
import type { PoolEvent, Proposal } from "@motion-carried/core";
import { deriveEvents } from "./events.js";
import { headline, sentence } from "./messages.js";
import { T0 } from "./test-support/fixtures.js";
import { setup } from "./test-support/testkit.js";

const approval = (signer: string, createdAt: number) =>
  ({ chunk: 0, signer, data: { scheme: "classic", signature: {} }, createdAt }) as never;

test("a signer who withdraws and approves again in the same second is a new event, not the old one repeated", () => {
  const { world } = setup();
  const { proposal } = world.smartDraft();
  const first: Proposal = { ...proposal, approvals: [approval("s1", T0 + 5)] };
  const withdrawn: Proposal = {
    ...first,
    approvals: [],
    history: [{ at: T0 + 5, from: "collecting", to: "collecting", event: "withdraw", note: "x" }],
  };
  const again: Proposal = { ...withdrawn, approvals: [approval("s1", T0 + 5)] };
  const one = deriveEvents(proposal, first, T0 + 5).filter((e) => e.type === "approval.added");
  const two = deriveEvents(withdrawn, again, T0 + 5).filter((e) => e.type === "approval.added");
  assert.equal(one.length, 1);
  assert.equal(two.length, 1);
  assert.notEqual(one[0]?.id, two[0]?.id, "the second approval is not swallowed as a duplicate");
  // The same transition written twice is still one event.
  assert.equal(
    deriveEvents(proposal, first, T0 + 5)[0]?.id,
    deriveEvents(proposal, first, T0 + 6)[0]?.id,
  );
});

test("an event names what the proposal is for, and only a payout is counted in payments", () => {
  const { world } = setup();
  const { proposal } = world.smartDraft();
  const created = deriveEvents(undefined, proposal, T0);
  assert.equal(created[0]?.purpose, "payout");

  const event = (purpose: PoolEvent["purpose"]): PoolEvent =>
    ({
      seq: 1,
      id: "a".repeat(32),
      type: "chunk.executed",
      network: "testnet",
      treasury: "C".padEnd(56, "A"),
      proposal: "b".repeat(64),
      short: "bbbbbbbb",
      at: T0,
      chunks: { done: 1, total: 3 },
      ...(purpose === undefined ? {} : { purpose }),
    }) as PoolEvent;
  assert.match(sentence(event("payout")), /1 of 3 payments executed/);
  assert.match(sentence(event("governance")), /1 of 3 steps executed/);
  assert.match(headline(event("maintenance")), /1 of 3 steps executed/);
  assert.match(
    sentence(event(undefined)),
    /steps/,
    "an event written before purposes were kept does not claim a payment",
  );
  const consumed = { ...event("governance"), type: "chunk.consumed" } as PoolEvent;
  assert.match(sentence(consumed), /a step's authorization was used on chain/);
  assert.doesNotMatch(sentence(consumed), /payment/);
});

test("a webhook change reads as one plain sentence that names no URL", () => {
  const change = {
    seq: 2,
    id: "c".repeat(32),
    type: "webhook.changed",
    network: "testnet",
    treasury: "C".padEnd(56, "A"),
    proposal: "",
    short: "",
    at: T0,
    webhook: { action: "registered", by: "GABC1234", active: 2, total: 3 },
  } as PoolEvent;
  assert.match(
    sentence(change),
    /was registered or registered again by GABC1234 \(2 of 3 webhooks active now\)/,
  );
  assert.match(headline(change), /a webhook was registered/);
  assert.match(
    sentence({ ...change, webhook: { ...change.webhook, action: "removed" } } as PoolEvent),
    /was removed by GABC1234/,
  );
});

test("an access change reads as one plain sentence that names the signer and the token's id, never a value", () => {
  const change = {
    seq: 3,
    id: "d".repeat(32),
    type: "access.changed",
    network: "testnet",
    treasury: "C".padEnd(56, "A"),
    proposal: "",
    short: "",
    at: T0,
    access: {
      action: "issue",
      by: "GABC...WXYZ",
      active: 2,
      token: { id: "1".repeat(16), kind: "feed" },
    },
  } as PoolEvent;
  assert.match(
    sentence(change),
    new RegExp(
      `feed token ${"1".repeat(16)} was issued for testnet treasury .* by GABC...WXYZ \\(2 read tokens active now\\)`,
    ),
  );
  assert.match(headline(change), /a feed token was issued/);
  const on = { ...change, access: { action: "on", by: "GABC...WXYZ", active: 0 } } as PoolEvent;
  assert.match(sentence(on), /turned on by GABC...WXYZ/);
  assert.match(headline(on), /private reads turned on/);
  const off = { ...change, access: { action: "off", by: "GABC...WXYZ", active: 0 } } as PoolEvent;
  assert.match(sentence(off), /turned off by GABC...WXYZ.*Every read token was revoked/);
  assert.match(headline(off), /private reads turned off/);
  const revoked = {
    ...change,
    access: {
      action: "revoke",
      by: "GABC...WXYZ",
      active: 1,
      token: { id: "2".repeat(16), kind: "bearer" },
    },
  } as PoolEvent;
  assert.match(
    sentence(revoked),
    /read token 2{16} of .* was revoked by GABC...WXYZ \(1 read token active now\)/,
  );
  assert.match(headline(revoked), /a read token was revoked/);
});
