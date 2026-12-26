import assert from "node:assert/strict";
import { test } from "node:test";
import { creationsOf, noteCreationOf, startCreation } from "./creation-record.js";
import { ACCOUNT, testApp } from "./test-support.js";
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
