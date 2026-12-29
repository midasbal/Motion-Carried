import assert from "node:assert/strict";
import { test } from "node:test";
import type { rpc } from "@stellar/stellar-sdk";
import { sameDraftReads } from "./network.js";
import { readSideBySide } from "./payout/known.js";
import { askBookStatus } from "./payout/proposal-check.js";
import type { PoolClient } from "./pool/client.js";

/** A node that counts what it is asked and answers each question with the number of the ask. */
function countingNode(failFirst = false): { server: rpc.Server; asked: string[] } {
  const asked: string[] = [];
  let failed = !failFirst;
  const answer = (method: string) => async (arg: unknown) => {
    asked.push(`${method}:${JSON.stringify(arg)}`);
    if (!failed) {
      failed = true;
      throw new Error("the node did not answer");
    }
    return { method, n: asked.length };
  };
  const server = {
    simulateTransaction: answer("simulateTransaction"),
    getLedgerEntries: answer("getLedgerEntries"),
    getLatestLedger: answer("getLatestLedger"),
  } as unknown as rpc.Server;
  return { server, asked };
}

test("within one draft the same simulation and the same ledger keys are asked of the node once, and a different question is asked", async () => {
  const { server, asked } = countingNode();
  const draft = sameDraftReads(server);
  const [a, b] = await Promise.all([
    draft.simulateTransaction({ id: 1 } as never),
    draft.simulateTransaction({ id: 1 } as never),
  ]);
  assert.equal(a, b, "the second asker gets the first one's answer");
  await draft.simulateTransaction({ id: 2 } as never);
  await draft.getLedgerEntries({ id: 1 } as never);
  await draft.getLedgerEntries({ id: 1 } as never);
  assert.equal(asked.length, 3, `asked ${asked.join(" | ")}`);
});

test("the position of the ledger is never held: every ask goes to the node", async () => {
  const { server, asked } = countingNode();
  const draft = sameDraftReads(server);
  await draft.getLatestLedger();
  await draft.getLatestLedger();
  assert.equal(asked.length, 2);
});

test("a read that failed is not held, so the next ask goes to the node again; and a second draft holds nothing from the first", async () => {
  const { server, asked } = countingNode(true);
  const first = sameDraftReads(server);
  await assert.rejects(first.simulateTransaction({ id: 1 } as never));
  await first.simulateTransaction({ id: 1 } as never);
  assert.equal(asked.length, 2, "the failure was not kept");
  await first.simulateTransaction({ id: 1 } as never);
  assert.equal(asked.length, 2, "the answer was kept inside the draft");
  const second = sameDraftReads(server);
  await second.simulateTransaction({ id: 1 } as never);
  assert.equal(asked.length, 3, "another draft reads the chain again");
});

test("reads go side by side up to the limit, answers keep the order of the items, and a failure is the failure of all", async () => {
  let running = 0;
  let most = 0;
  const out = await readSideBySide([1, 2, 3, 4, 5, 6, 7, 8, 9], 4, async (n) => {
    running++;
    most = Math.max(most, running);
    await new Promise((resolve) => setTimeout(resolve, 5 * (10 - n)));
    running--;
    return n * 10;
  });
  assert.deepEqual(out, [10, 20, 30, 40, 50, 60, 70, 80, 90]);
  assert.equal(most, 4, "never more than the limit at once, and the limit is used");
  await assert.rejects(
    readSideBySide([1, 2, 3], 2, async (n) => {
      if (n === 2) throw new Error("window unreadable");
      return n;
    }),
    /window unreadable/,
  );
});

test("the pool is asked once about a treasury's books for both checks that need the answer, and a failure reaches each of them", async () => {
  let asked = 0;
  const client = (): PoolClient =>
    ({
      bookStatus: async () => {
        asked++;
        return { atCreation: true, fromLedger: 12 };
      },
    }) as unknown as PoolClient;
  const status = askBookStatus(client, "C");
  assert.deepEqual(await status, { atCreation: true, fromLedger: 12 });
  assert.deepEqual(await status, { atCreation: true, fromLedger: 12 });
  assert.equal(asked, 1);
  const broken = askBookStatus(() => {
    throw new Error("no pool");
  }, "C");
  await assert.rejects(broken, /no pool/);
  await assert.rejects(broken, /no pool/);
});
