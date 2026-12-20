import assert from "node:assert/strict";
import { test } from "node:test";
import type { PoolEvent } from "@motion-carried/core";
import { describeEvent } from "./watch.js";

const base = {
  seq: 1,
  id: "a".repeat(32),
  network: "testnet",
  treasury: "C".padEnd(56, "A"),
  proposal: "b".repeat(64),
  short: "bbbbbbbb",
  at: 1_800_000_000,
} as const;

test("an event is described from its numbers, including a withdrawn approval", () => {
  const ev = (e: Partial<PoolEvent> & Pick<PoolEvent, "type">): PoolEvent => ({ ...base, ...e });
  assert.equal(describeEvent(ev({ type: "proposal.created" })), "Proposal bbbbbbbb created");
  assert.equal(
    describeEvent(ev({ type: "approval.added", approvals: { have: 1, need: 2 } })),
    "Proposal bbbbbbbb: 1 of 2 approvals",
  );
  assert.equal(
    describeEvent(ev({ type: "approval.withdrawn", approvals: { have: 1, need: 2 } })),
    "Proposal bbbbbbbb: an approval was withdrawn (1 of 2 approvals left)",
  );
  assert.equal(
    describeEvent(
      ev({
        type: "proposal.stopped",
        purpose: "payout",
        chunks: { done: 1, total: 3 },
        reason: "expired",
      }),
    ),
    "Proposal bbbbbbbb stopped after 1 of 3 payments (expired)",
  );
  assert.equal(
    describeEvent(
      ev({
        type: "proposal.stopped",
        purpose: "governance",
        chunks: { done: 1, total: 3 },
        reason: "expired",
      }),
    ),
    "Proposal bbbbbbbb stopped after 1 of 3 steps (expired)",
  );
  assert.equal(
    describeEvent(
      ev({
        type: "webhook.changed",
        proposal: "",
        short: "",
        webhook: { action: "registered", by: "GABC1234", active: 2, total: 2 },
      }),
    ),
    "A webhook was registered (2 active)",
  );
  const access = (a: NonNullable<PoolEvent["access"]>) =>
    describeEvent(ev({ type: "access.changed", proposal: "", short: "", access: a }));
  assert.equal(
    access({ action: "on", by: "GABC...WXYZ", active: 0 }),
    "Private reads turned on by GABC...WXYZ",
  );
  assert.equal(
    access({
      action: "issue",
      by: "GABC...WXYZ",
      active: 2,
      token: { id: "1".repeat(16), kind: "feed" },
    }),
    `feed token ${"1".repeat(16)} issued by GABC...WXYZ (2 tokens active)`,
  );
  assert.equal(
    access({
      action: "revoke",
      by: "GABC...WXYZ",
      active: 1,
      token: { id: "2".repeat(16), kind: "bearer" },
    }),
    `bearer token ${"2".repeat(16)} revoked by GABC...WXYZ (1 token active)`,
  );
  assert.equal(
    access({ action: "off", by: "GABC...WXYZ", active: 0 }),
    "Private reads turned off by GABC...WXYZ",
  );
});
