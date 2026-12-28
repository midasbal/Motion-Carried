import assert from "node:assert/strict";
import { test } from "node:test";
import { PoolError, type PoolProposal, type Proposal } from "@motion-carried/core";
import { unfinishedCreation } from "./creation-record.js";
import {
  CARD_POOL_SECONDS,
  type CardReads,
  readReferenceCard,
  smartPairCheckable,
} from "./first-minute.js";
import type { IndependentResult } from "./independent.js";
import type { ListStore } from "./passkey.js";
import { classicTreasury } from "./test-support.js";

const base = (): Proposal => classicTreasury().proposal;

/** The pool's answer: the proposal, run on the chain (an executed chunk with its ledger) or not yet. */
function answer(executed: boolean, unverified?: { chunk: number; reason: string }[]): PoolProposal {
  const p = base();
  const proposal: Proposal = executed
    ? {
        ...p,
        chunks: p.chunks.map((c) => ({
          ...c,
          state: "executed" as const,
          txHash: "ab".repeat(32),
          ledger: 4321,
        })),
      }
    : p;
  return { proposal, version: 1, ...(unverified ? { unverified } : {}) } as unknown as PoolProposal;
}

const checks = (n: number, bad = 0) =>
  Array.from({ length: n }, (_, i) => ({ chunk: 0, what: `row ${i}`, ok: i >= bad, detail: "" }));

const independent = (over: Partial<IndependentResult["report"]> = {}): IndependentResult => {
  const report = { available: true, failed: 0, checks: checks(7), ...over };
  return {
    report,
    text: `Independent check in this browser: ${report.checks.length} comparisons.`,
    scope: "",
    blocked: undefined,
    overridable: false,
    skipped: false,
    coverage: [],
  } as IndependentResult;
};

const reads = (over: Partial<CardReads> = {}): CardReads => ({
  fetch: async () => answer(true),
  independent: async () => independent(),
  ...over,
});

test("the card says it worked only when the proposal was recomputed here, the second check agreed on every comparison and the chain was compared", async () => {
  const asked: boolean[] = [];
  const out = await readReferenceCard(
    reads({
      fetch: async (_id, check) => {
        asked.push(check);
        return answer(true);
      },
    }),
  );
  assert.equal(out.kind, "done");
  assert.match(out.text, /Recomputed on this device just now, from the bytes the pool sent/);
  assert.match(out.text, /agrees on 7 of 7 comparisons/);
  assert.match(out.text, /compared with the chain: the payment is on the chain, in ledger 4321/);
  assert.deepEqual(asked, [false, true], "the pool's bytes first, the chain in a separate ask");
});

test("a pool that does not answer in ten seconds, one that is unreachable and one that has no such proposal each say so, and none shows the success line", async () => {
  assert.equal(CARD_POOL_SECONDS, 10);
  // A pool that takes the request and never answers: the deadline is shortened for the test only.
  const silent = await readReferenceCard(
    reads({ fetch: () => new Promise<PoolProposal>(() => {}) }),
    undefined,
    20,
  );
  assert.equal(silent.kind, "pool-silent");
  assert.match(silent.text, /did not answer within 10 seconds/);
  assert.doesNotMatch(silent.text, /Recomputed on this device just now/);
  const unreachable = await readReferenceCard(
    reads({
      fetch: async () => {
        throw new PoolError("chain_unavailable", "The pool cannot be reached");
      },
    }),
  );
  assert.equal(unreachable.kind, "pool-silent");
  assert.match(unreachable.text, /did not answer within 10 seconds/);
  assert.doesNotMatch(unreachable.text, /Recomputed on this device just now/);
  const lacks = await readReferenceCard(
    reads({
      fetch: async () => {
        throw new PoolError("not_found", "nothing");
      },
    }),
  );
  assert.equal(lacks.kind, "pool-lacks");
  assert.doesNotMatch(lacks.text, /Recomputed on this device just now/);
});

test("when the pool answered but the chain could not be read, the card says it recomputed here and that the chain was not compared, and never the success line", async () => {
  const unread = await readReferenceCard(
    reads({
      fetch: async (_id, check) =>
        check
          ? answer(true, [
              {
                chunk: 0,
                reason: "The network could not be read, so this payment was not checked.",
              },
            ])
          : answer(true),
    }),
  );
  assert.equal(unread.kind, "chain-unread");
  assert.match(unread.text, /^Recomputed on this device just now/);
  assert.match(unread.text, /could not be compared with the chain/);
  assert.doesNotMatch(unread.text, /was also compared with the chain: the payment/);

  const down = await readReferenceCard(
    reads({
      fetch: async (_id, check) => {
        if (check) throw new Error("The Soroban RPC answered HTTP 502");
        return answer(true);
      },
    }),
  );
  assert.equal(down.kind, "chain-unread");
  assert.match(down.text, /The chain was not asked successfully/);
});

test("a second check that disagrees, did not run or did not read everything is never shown as checked", async () => {
  for (const report of [
    { available: true, failed: 1, checks: checks(7, 1) },
    { available: false, failed: 0, checks: [] },
    {
      available: true,
      failed: 0,
      checks: [...checks(6), { chunk: 0, what: "x", ok: false, unread: true, detail: "" }],
    },
  ]) {
    const out = await readReferenceCard(reads({ independent: async () => independent(report) }));
    assert.equal(out.kind, "problem");
    assert.match(out.text, /not shown as checked/);
    assert.doesNotMatch(out.text, /agrees on/);
  }
});

test("a pool answer that was refused is a problem that names why, not a recompute", async () => {
  const out = await readReferenceCard(
    reads({
      fetch: async () => {
        throw new Error("The pool's answer does not match its own digest.");
      },
    }),
  );
  assert.equal(out.kind, "problem");
  assert.match(out.text, /refused, so nothing is shown as recomputed/);
});

test("'Continue your creation' is offered only for a creation that made an account and was not finished", () => {
  const rows = (...r: object[]): ListStore => {
    const items = new Map<string, string>([["motion-carried.creations", JSON.stringify(r)]]);
    return { getItem: (k) => items.get(k) ?? null, setItem: (k, v) => void items.set(k, v) };
  };
  const rec = (over: object) => ({
    network: "testnet",
    token: "t",
    name: "",
    mode: "full",
    signers: [],
    step: "",
    stage: "created",
    startedAt: 1,
    updatedAt: 2,
    ...over,
  });
  assert.equal(unfinishedCreation(undefined, "testnet"), undefined);
  assert.equal(unfinishedCreation(rows(), "testnet"), undefined);
  assert.equal(
    unfinishedCreation(rows(rec({ account: "CABC", stage: "finished" })), "testnet"),
    undefined,
  );
  assert.equal(
    unfinishedCreation(rows(rec({ stage: "started" })), "testnet"),
    undefined,
    "no account yet: nothing to continue",
  );
  assert.equal(
    unfinishedCreation(rows(rec({ account: "CABC" })), "mainnet"),
    undefined,
    "another network",
  );
  assert.equal(unfinishedCreation(rows(rec({ account: "CABC" })), "testnet")?.account, "CABC");
  assert.equal(
    unfinishedCreation(rows(rec({ account: "CABC", stage: "stopped" })), "testnet")?.account,
    "CABC",
  );
});

test("the smart pair shows only while the RPC still holds the creation ledger, and stays out of the way when the RPC cannot say", async () => {
  const health = (oldestLedger?: number) => ({
    getHealth: async () => (oldestLedger === undefined ? {} : { oldestLedger }),
  });
  assert.equal(await smartPairCheckable(health(6_459_626)), true);
  assert.equal(await smartPairCheckable(health(6_459_627)), false);
  assert.equal(await smartPairCheckable(health()), undefined);
  assert.equal(
    await smartPairCheckable({
      getHealth: async () => {
        throw new Error("down");
      },
    }),
    undefined,
  );
  assert.equal(await smartPairCheckable(undefined), undefined);
});
