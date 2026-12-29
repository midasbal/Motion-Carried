import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { ChainReaders, Proposal } from "@motion-carried/core";
import { approveFrom, approveVerdict } from "./approve.js";
import { executeFrom, executeVerdict } from "./execute.js";
import { lifecycleFrom, lifecycleVerdict } from "./lifecycle.js";
import { once, sharedOf } from "./proposal.js";
import { classicTreasury, fakePool, testApp } from "./test-support.js";

/** A treasury's Horizon that counts how often its account is read. */
function counted(): {
  readonly proposal: Proposal;
  readonly horizon: ChainReaders["horizon"];
  readonly reads: () => number;
} {
  const { proposal, horizon } = classicTreasury();
  let n = 0;
  const loadAccount = (horizon as unknown as { loadAccount: () => Promise<unknown> }).loadAccount;
  return {
    proposal,
    horizon: {
      ...(horizon as object),
      loadAccount: async () => {
        n++;
        return loadAccount();
      },
    } as unknown as ChainReaders["horizon"],
    reads: () => n,
  };
}

test("the three signing sections are made from what the page read: no read of the proposal, the treasury or the pool follows it", async () => {
  const { proposal, horizon, reads } = counted();
  const pool = fakePool({});
  const app = testApp(pool, { horizon });
  const open: Proposal = { ...proposal, status: "ready" };
  const shared = await sharedOf(app, open);
  const readsAfterPage = reads();
  const callsAfterPage = pool.calls.length;
  assert.ok(readsAfterPage >= 1, "the page read the treasury once");

  const approve = approveFrom(app, shared);
  const execute = executeFrom(app, shared);
  const lifecycle = lifecycleFrom(app, shared, shared.screen.state as never);
  assert.equal(approve.kind, "ready");
  assert.equal(execute.kind, "ready");
  assert.equal(lifecycle.kind, "ready");
  assert.equal(reads(), readsAfterPage, "the sections read the treasury again");
  assert.equal(pool.calls.length, callsAfterPage, "the sections asked the pool again");
  // The plan to execute is typed always, as it was when the section read the proposal itself.
  assert.ok(execute.kind === "ready" && execute.plan.kind === "type-id");
});

test("a proposal that cannot be approved, run or cancelled is said so from the proposal alone, with nothing read", async () => {
  const { proposal, horizon, reads } = counted();
  const app = testApp(fakePool({}), { horizon });
  const done: Proposal = { ...proposal, status: "executed" };
  assert.match(approveVerdict(app, done) ?? "", /takes no more approvals/);
  assert.equal(executeVerdict(app, done), "Every chunk of this proposal has run.");
  assert.match(lifecycleVerdict(app, done) ?? "", /nothing left to cancel or withdraw/);
  const cancelled: Proposal = { ...proposal, status: "invalidated" };
  assert.match(approveVerdict(app, cancelled) ?? "", /takes no more approvals/);
  assert.match(executeVerdict(app, cancelled) ?? "", /not ready to execute/);
  assert.equal(approveVerdict(app, { ...proposal, status: "collecting" }), undefined);
  assert.equal(executeVerdict(app, { ...proposal, status: "collecting" }) === undefined, false);
  assert.equal(reads(), 0, "a verdict read the chain");
});

test("what a section holds after the proposal moved on is the verdict, with no read, so nothing is left loading", async () => {
  const { proposal, horizon } = counted();
  const app = testApp(fakePool({}), { horizon });
  const shared = await sharedOf(app, { ...proposal, status: "executed" });
  const before = shared.screen;
  assert.deepEqual(approveFrom(app, shared).kind, "unavailable");
  assert.deepEqual(executeFrom(app, shared).kind, "unavailable");
  assert.equal(shared.screen, before);
});

test("the payee guard is read once for every section that asks and again only after a failure", async () => {
  let asked = 0;
  let failing = true;
  const ask = once(async () => {
    asked++;
    if (failing) throw new Error("the pool did not answer");
    return asked;
  });
  await assert.rejects(ask(), /did not answer/);
  failing = false;
  const [a, b, c] = await Promise.all([ask(), ask(), ask()]);
  assert.equal(asked, 2, "one failed read and one that was shared by the three callers");
  assert.deepEqual([a, b, c], [2, 2, 2]);
  assert.equal(await ask(), 2, "a later caller gets the same answer");
  assert.equal(asked, 2);
});

test("the signing sections of the proposal page read nothing of their own and never say Loading", () => {
  const here = new URL(".", import.meta.url).pathname.replace("/test/dist/", "/src/");
  const pages = here.replace("/data/", "/pages/");
  for (const name of ["approve", "execute", "lifecycle"]) {
    const text = readFileSync(`${pages}${name}.tsx`, "utf8");
    assert.ok(!/Loading\.\.\./.test(text), `${name}.tsx says Loading...`);
    assert.ok(
      !/\bload(Approve|Execute|Lifecycle)\b/.test(text),
      `${name}.tsx reads the proposal again`,
    );
    assert.ok(/shared/.test(text), `${name}.tsx does not take what the page read`);
  }
});
