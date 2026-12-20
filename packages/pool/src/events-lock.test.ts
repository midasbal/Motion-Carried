import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { openProposal } from "@motion-carried/core";
import { PostgresStore } from "./postgres.js";
import { makeWorld, T0 } from "./test-support/fixtures.js";
import { startTestPostgres, type TestPostgres } from "./test-support/pgserver.js";

/**
 * A reader follows a treasury's events by the highest number it has seen. A number is given when a
 * row is inserted but becomes visible when its transaction commits, so two writers of one treasury
 * that overlap could let a lower number appear after a higher one was read, and that event would
 * never be seen. The embedded test engine has one backend and cannot interleave transactions, so
 * this test checks what makes it impossible: every write to a treasury, new proposal or change to
 * an existing one, takes the treasury's lock before its first write.
 */
let pg: TestPostgres;
before(async () => {
  pg = await startTestPostgres();
});
after(async () => {
  await pg?.stop();
});

const WRITES = /^\s*(insert|update|delete)\b/i;

test("every write of a treasury's proposal and events starts behind that treasury's lock", async () => {
  await pg.reset();
  const seen: string[][] = [];
  let current: string[] = [];
  const store = new PostgresStore(pg.url, 1, {
    observe: (query) => {
      if (/^\s*begin\b/i.test(query)) current = [];
      current.push(query.replace(/\s+/g, " ").trim());
      if (/^\s*commit\b/i.test(query)) seen.push(current);
    },
  });
  try {
    const world = makeWorld();
    const key = world.keys[0];
    assert.ok(key);
    const p = openProposal(world.smartDraft(T0).proposal, T0);
    const entry = { proposal: p, proof: world.proof(p, key), updatedAt: T0 };
    await store.put(entry, null);
    const approved = {
      ...p,
      approvals: [{ chunk: 0, signer: "s1", createdAt: T0 + 5, history: [] }],
    } as unknown as typeof p;
    await store.put({ proposal: approved, proof: entry.proof, updatedAt: T0 + 5 }, 1);

    const puts = seen.filter((tx) => tx.some((q) => /into proposals|update proposals/i.test(q)));
    assert.equal(puts.length, 2, "one transaction for the new proposal, one for the change");
    for (const tx of puts) {
      const firstWrite = tx.findIndex((q) => WRITES.test(q));
      const lock = tx.findIndex((q) => /pg_advisory_xact_lock/i.test(q));
      assert.ok(lock >= 0, `a lock is taken: ${tx.join(" | ")}`);
      assert.ok(lock < firstWrite, `the lock comes before the first write: ${tx.join(" | ")}`);
    }
    // The change reads the row it replaces only after the lock.
    const change = puts[1] ?? [];
    assert.ok(
      change.findIndex((q) => /pg_advisory_xact_lock/i.test(q)) <
        change.findIndex((q) => /select proposal from proposals/i.test(q)),
    );
  } finally {
    await store.close();
  }
});
