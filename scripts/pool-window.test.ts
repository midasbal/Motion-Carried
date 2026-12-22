import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  BEHIND_PAUSES_MS,
  BEHIND_WAIT_MS,
  POOL_RETRY_PAUSE_MS,
  POOL_TIMEOUT_MS,
  POOL_WINDOW_MARGIN_MS,
  PoolClient,
  poolWorstCaseMs,
  RPC_READ_RETRIES,
  RPC_READ_WAIT_MS,
  retryingReads,
  rpcRetryWaitMs,
} from "@motion-carried/core";
import { repoPath } from "./live/repo.js";

test("the window a client gives the pool is its worst case plus a margin, all from the pool's own constants", () => {
  assert.equal(
    BEHIND_WAIT_MS,
    BEHIND_PAUSES_MS.reduce((a, b) => a + b, 0),
  );
  assert.equal(BEHIND_WAIT_MS, 25_750);
  assert.equal(rpcRetryWaitMs(), 18_600);
  assert.equal(poolWorstCaseMs(), 25_750 + 18_600 + POOL_RETRY_PAUSE_MS);
  assert.equal(POOL_TIMEOUT_MS, poolWorstCaseMs() + POOL_WINDOW_MARGIN_MS);
  assert.ok(POOL_WINDOW_MARGIN_MS > 0);
  assert.ok(
    POOL_TIMEOUT_MS >= poolWorstCaseMs(),
    "the window is never shorter than what the pool waits",
  );
  assert.equal(POOL_TIMEOUT_MS, 59_950);
  // A client made without a window uses it.
  const client = new PoolClient({ baseUrl: "http://127.0.0.1:1" }) as unknown as {
    timeoutMs: number;
  };
  assert.equal(client.timeoutMs, POOL_TIMEOUT_MS);
});

test("the constants the window is computed from are the ones the pool's reads really use", async () => {
  // The pool's repeat of a read waits the exported pause and nothing typed beside it.
  const chain = readFileSync(repoPath("packages", "pool", "src", "chain.ts"), "utf8");
  assert.match(chain, /setTimeout\(r, POOL_RETRY_PAUSE_MS\)/);
  assert.doesNotMatch(chain, /setTimeout\(r, \d+\)/);
  // A read that always fails in a way worth repeating is asked one more time than there are retries.
  let asks = 0;
  const server = {
    getLatestLedger: async () => {
      asks++;
      throw Object.assign(new Error("Request failed with status code 503"), {
        response: { status: 503 },
      });
    },
    // Not read by this check, but the wrapper holds reads back on these.
    _getLedgerEntries: async () => ({}),
    _simulateTransaction: async () => ({}),
    _getLatestLedger: async () => ({}),
    _getEvents: async () => ({}),
  };
  await assert.rejects(retryingReads(server as never, 0).getLatestLedger(), /503/);
  assert.equal(asks, RPC_READ_RETRIES + 1);
  assert.equal(RPC_READ_WAIT_MS, 600);
});
