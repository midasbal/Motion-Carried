import assert from "node:assert/strict";
import { test } from "node:test";
import { Networks } from "@stellar/stellar-sdk";
import {
  type ClassicHorizon,
  ClassicOutcomeUnknown,
  ClassicRejected,
  setupFee,
  submitClassic,
} from "./submit.js";

const tx = { hash: () => Buffer.alloc(32, 0xab), networkPassphrase: Networks.TESTNET };
const HASH = "ab".repeat(32);

const horizon = (
  submit: () => Promise<{ hash: string; ledger: number }>,
  lookup: () => Promise<{ successful: boolean; ledger_attr?: number }>,
): ClassicHorizon & { lookups: number } => {
  const h = {
    lookups: 0,
    submitTransaction: submit,
    transactions: () => ({
      transaction: (hash: string) => ({
        call: () => {
          assert.equal(hash, HASH, "the lookup asks for the transaction's own hash");
          h.lookups++;
          return lookup();
        },
      }),
    }),
  };
  return h;
};

const error = (status: number, codes?: unknown): Error =>
  Object.assign(new Error(`status ${status}`), {
    response: { status, data: codes ? { extras: { result_codes: codes } } : {} },
  });

const quick = { waitSeconds: 0.2, pollMs: 5 };

test("an answer with no result codes is not a rejection: the hash is looked up and the landed transaction is returned", async () => {
  let calls = 0;
  const h = horizon(
    async () => {
      throw error(504);
    },
    async () => {
      calls++;
      if (calls < 3) throw error(404);
      return { successful: true, ledger_attr: 4242 };
    },
  );
  assert.deepEqual(await submitClassic(h, tx, quick), { hash: HASH, ledger: 4242 });
  assert.equal(h.lookups, 3);
});

test("a transaction that never shows up is reported as an unknown outcome with its hash, not as rejected", async () => {
  const h = horizon(
    async () => {
      throw new Error("fetch failed");
    },
    async () => {
      throw error(404);
    },
  );
  await assert.rejects(submitClassic(h, tx, quick), (e: unknown) => {
    assert.ok(e instanceof ClassicOutcomeUnknown);
    assert.equal(e.hash, HASH);
    assert.match(e.message, new RegExp(`outcome unknown after 0.2 s: ${HASH}`));
    assert.doesNotMatch(e.message, /rejected/);
    return true;
  });
});

test("result codes are a rejection and the transaction is not looked up", async () => {
  const h = horizon(
    async () => {
      throw error(400, { transaction: "tx_bad_auth" });
    },
    async () => ({ successful: true }),
  );
  await assert.rejects(submitClassic(h, tx, quick), (e: unknown) => {
    assert.ok(e instanceof ClassicRejected);
    assert.match(e.message, /rejected by the network: .*tx_bad_auth/);
    return true;
  });
  assert.equal(h.lookups, 0);
});

test("a request Horizon calls malformed is a rejection too, but a timeout is an open outcome", async () => {
  const bad = horizon(
    async () => {
      throw error(400);
    },
    async () => ({ successful: true }),
  );
  await assert.rejects(submitClassic(bad, tx, quick), ClassicRejected);
  assert.equal(bad.lookups, 0);
  const limited = horizon(
    async () => {
      throw error(408);
    },
    async () => ({ successful: true, ledger_attr: 7 }),
  );
  assert.equal((await submitClassic(limited, tx, quick)).ledger, 7);
});

test("a transaction that landed and failed is said to have failed, not to be unknown", async () => {
  const h = horizon(
    async () => {
      throw error(502);
    },
    async () => ({ successful: false }),
  );
  await assert.rejects(submitClassic(h, tx, quick), /landed and failed/);
});

test("a success is returned as Horizon gave it", async () => {
  const h = horizon(
    async () => ({ hash: HASH, ledger: 9 }),
    async () => {
      throw new Error("not asked");
    },
  );
  assert.deepEqual(await submitClassic(h, tx), { hash: HASH, ledger: 9 });
});

test("the fee per operation follows the network's busy-time rate and never falls below the floor", async () => {
  const stats = (p90: string) => ({
    feeStats: async () => ({ fee_charged: { p90, p50: p90 } }) as never,
  });
  assert.equal(await setupFee(stats("100")), "1000");
  assert.equal(await setupFee(stats("4000")), "6000");
  assert.equal(await setupFee({ feeStats: async () => Promise.reject(new Error("down")) }), "1000");
});

test("a busy answer is sent again as it was, then lands; one that stays busy is a refusal, never an open outcome", async () => {
  let sends = 0;
  const busy = Object.assign(new Error("busy"), { response: { status: 429, data: {} } });
  const pacing = { pausesMs: [1, 1], pause: async () => {} };
  const h = horizon(
    async () => {
      sends++;
      if (sends < 3) throw busy;
      return { hash: HASH, ledger: 7 };
    },
    async () => ({ successful: true }),
  );
  assert.deepEqual(await submitClassic(h, tx, { ...quick, pacing }), { hash: HASH, ledger: 7 });
  assert.equal(sends, 3);
  assert.equal(h.lookups, 0, "a busy answer is not looked up as if it might have landed");

  const stuck = horizon(
    async () => {
      throw busy;
    },
    async () => ({ successful: true }),
  );
  await assert.rejects(submitClassic(stuck, tx, { ...quick, pacing }), ClassicRejected);
  assert.equal(stuck.lookups, 0);
});
