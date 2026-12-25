import assert from "node:assert/strict";
import { test } from "node:test";
import { type Horizon, Networks, type rpc, type Transaction } from "@stellar/stellar-sdk";
import {
  isHorizonBusy,
  NetworkBusy,
  SEND_PAUSES_MS,
  SubmissionRefused,
  sendRetrying,
  submitRetrying,
} from "./send.js";

const tx = { id: "signed", networkPassphrase: Networks.TESTNET } as unknown as Transaction;

function server(answers: readonly string[]) {
  const seen: unknown[] = [];
  const queue = [...answers];
  const s = {
    sendTransaction: async (t: unknown) => {
      seen.push(t);
      return { status: queue.shift() ?? "PENDING", hash: "ab" };
    },
  } as unknown as rpc.Server;
  return { s, seen };
}

const paused: number[] = [];
const pacing = { pause: async (ms: number) => void paused.push(ms) };

test("try again later is sent again after a pause, the same transaction each time, until it is taken", async () => {
  paused.length = 0;
  const { s, seen } = server(["TRY_AGAIN_LATER", "TRY_AGAIN_LATER", "PENDING"]);
  const answer = await sendRetrying(s, tx, pacing);
  assert.equal(answer.status, "PENDING");
  assert.deepEqual(paused, [2000, 4000]);
  assert.equal(seen.length, 3);
  assert.ok(seen.every((t) => t === tx));
});

test("after the last try it gives up in plain words with the number of tries", async () => {
  const { s, seen } = server(Array.from({ length: 9 }, () => "TRY_AGAIN_LATER"));
  await assert.rejects(sendRetrying(s, tx, pacing), (e: unknown) => {
    assert.ok(e instanceof NetworkBusy);
    assert.ok(e instanceof SubmissionRefused);
    assert.equal(e.tries, SEND_PAUSES_MS.length + 1);
    assert.equal(
      e.message,
      "Submission refused: the network is busy and did not take it. Nothing was sent; try again shortly. It was tried 5 times.",
    );
    return true;
  });
  assert.equal(seen.length, 5);
});

test("any other answer is returned to the caller at once, never retried", async () => {
  for (const status of ["ERROR", "DUPLICATE", "PENDING"]) {
    const { s, seen } = server([status, "PENDING"]);
    assert.equal((await sendRetrying(s, tx, pacing)).status, status);
    assert.equal(seen.length, 1);
  }
});

const horizonError = (status: number, type?: string) =>
  Object.assign(new Error(`status ${status}`), {
    response: { status, ...(type ? { data: { type } } : {}) },
  });

test("only a clear busy answer of Horizon counts: over capacity or rate limited, not a timeout or a refusal", () => {
  assert.ok(
    isHorizonBusy(horizonError(503, "https://stellar.org/horizon-errors/server_over_capacity")),
  );
  assert.ok(isHorizonBusy(horizonError(429)));
  assert.ok(!isHorizonBusy(horizonError(504, "https://stellar.org/horizon-errors/timeout")));
  assert.ok(!isHorizonBusy(horizonError(503)));
  assert.ok(
    !isHorizonBusy(horizonError(400, "https://stellar.org/horizon-errors/transaction_failed")),
  );
  assert.ok(!isHorizonBusy(new Error("socket hang up")));
});

test("a Horizon submission is retried on a busy answer and thrown as it came on any other", async () => {
  paused.length = 0;
  let calls = 0;
  const lands = {
    submitTransaction: async () => {
      if (++calls < 2) throw horizonError(429);
      return { hash: "cd", ledger: 7 };
    },
  } as unknown as Horizon.Server;
  assert.equal((await submitRetrying(lands, tx, pacing)).ledger, 7);
  assert.equal(calls, 2);

  const refused = horizonError(400, "https://stellar.org/horizon-errors/transaction_failed");
  const never = {
    submitTransaction: async () => {
      calls++;
      throw refused;
    },
  } as unknown as Horizon.Server;
  calls = 0;
  await assert.rejects(submitRetrying(never, tx, pacing), (e: unknown) => e === refused);
  assert.equal(calls, 1);
});
