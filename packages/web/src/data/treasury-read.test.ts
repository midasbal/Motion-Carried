import assert from "node:assert/strict";
import { test } from "node:test";
import { creationsOf, noteCreationOf, startCreation } from "./creation-record.js";
import { ACCOUNT, fakePool, testApp } from "./test-support.js";
import { newTreasuryReads } from "./treasury-read.js";

test("the sections of a page ask for the same read and a failed read is asked again, not kept", async () => {
  const app = testApp({ fetch: async () => new Response("{}") } as never, {} as never);
  const reads = newTreasuryReads(app, ACCOUNT);
  const first = reads.authority();
  assert.equal(reads.authority(), first, "a second section shares the first section's read");
  assert.equal(reads.rules(), reads.rules(), "the rules are read once for every section");
  await assert.rejects(first);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const again = reads.authority();
  assert.notEqual(again, first, "a read that failed is not kept");
  reads.renew();
  assert.notEqual(reads.authority(), again, "renew forgets what was read");
  await assert.rejects(again);
});

test("a creation record keeps the public form and a record is found again by its code", () => {
  const rows = new Map<string, string>();
  const store = {
    getItem: (k: string) => rows.get(k) ?? null,
    setItem: (k: string, v: string) => void rows.set(k, v),
  };
  const plan = { token: "AB12CD34", mode: "full", input: { network: "testnet", name: "grants" } };
  const form = {
    limit: "100",
    noLimit: false,
    period: "day" as const,
    governance: "",
    payout: "2",
  };
  assert.ok(startCreation(store, plan as never, ["delegated:G1"], 10, form));
  assert.ok(
    noteCreationOf(store, "testnet", "AB12CD34", { account: ACCOUNT, stage: "created" }, 11),
  );
  const [kept] = creationsOf(store, "testnet");
  assert.deepEqual(kept?.form, form);
  assert.equal(kept?.account, ACCOUNT);
  assert.equal(noteCreationOf(store, "testnet", "ZZZZZZZZ", { stage: "stopped" }, 12), false);
});

test("one page load of a classic treasury asks the chain for its account fewer times than its sections would each alone", async () => {
  const { loadAttention, loadAuthority, loadHealth } = await import("./treasury.js");
  const { loadDrillChoices } = await import("./drill.js");
  const { classicTreasury } = await import("./test-support.js");
  const t = classicTreasury();
  const real = (t.horizon as unknown as { loadAccount: (...a: unknown[]) => Promise<unknown> })
    .loadAccount;
  let asked = 0;
  const horizon = {
    ...(t.horizon as object),
    loadAccount: async (...args: unknown[]) => {
      asked += 1;
      return real(...args);
    },
  } as unknown as typeof t.horizon;
  const address = t.treasury.publicKey();
  const app = testApp(fakePool({ "/v1/proposals?": { items: [] } }), { horizon } as never);
  type Reads = ReturnType<typeof newTreasuryReads>;
  const sections: ((reads: Reads) => Promise<unknown>)[] = [
    (reads) => loadAttention(app, address, reads),
    (reads) => loadAuthority(app, reads),
    (reads) => loadHealth(reads),
    (reads) => loadDrillChoices(app, reads),
  ];
  // The page: every section shares one read.
  const shared = newTreasuryReads(app, address);
  await Promise.allSettled(sections.map((s) => s(shared)));
  const onePage = asked;
  // The same sections, each on a read of its own: what a loader that falls back to its own read costs.
  const alone: number[] = [];
  for (const s of sections) {
    asked = 0;
    await s(newTreasuryReads(app, address)).catch(() => undefined);
    alone.push(asked);
  }
  const eachAlone = alone.reduce((a, b) => a + b, 0);
  assert.ok(onePage >= 1, "the account was read");
  assert.ok(
    onePage < eachAlone,
    `a page load asks ${onePage} times and its sections alone ${eachAlone} times: sharing must save reads`,
  );
  // The whole page costs what its most demanding section costs alone: no section reads again for itself.
  assert.equal(
    onePage,
    Math.max(...alone),
    `a page load asks ${onePage} times, the most any one section asks alone is ${Math.max(...alone)} (${alone.join(", ")})`,
  );
  // And the loaders cannot be called without the shared read: the type says so.
  // @ts-expect-error reads is required, so a section cannot fall back to a read of its own
  const withoutReads = () => loadHealth();
  assert.equal(typeof withoutReads, "function");
});
