import assert from "node:assert/strict";
import { test } from "node:test";
import type { rpc } from "@stellar/stellar-sdk";
import { isOverloaded, retryingReads } from "./network.js";

function fake(failures: unknown[]): {
  server: rpc.Server;
  calls: () => number;
  sent: () => number;
} {
  let calls = 0;
  let sent = 0;
  const server = {
    async simulateTransaction() {
      calls++;
      const f = failures.shift();
      if (f !== undefined) throw f;
      return "simulated";
    },
    async sendTransaction() {
      sent++;
      throw { code: -32004, message: "preflight queue full; retry later" };
    },
  } as unknown as rpc.Server;
  return { server, calls: () => calls, sent: () => sent };
}

const overloaded = { code: -32004, message: "preflight queue full; retry later" };

test("an overloaded answer is retried and then succeeds; a real error is not retried", async () => {
  const a = fake([overloaded, overloaded]);
  const got = await (
    retryingReads(a.server, 1) as unknown as { simulateTransaction(): Promise<string> }
  ).simulateTransaction();
  assert.equal(got, "simulated");
  assert.equal(a.calls(), 3);
  const b = fake([new Error("contract error 10")]);
  await assert.rejects(
    () =>
      (
        retryingReads(b.server, 1) as unknown as { simulateTransaction(): Promise<string> }
      ).simulateTransaction(),
    /contract error 10/,
  );
  assert.equal(b.calls(), 1);
});

test("it gives up after a few tries with the original error, and sending is never repeated", async () => {
  const a = fake(Array.from({ length: 20 }, () => overloaded));
  await assert.rejects(
    () =>
      (
        retryingReads(a.server, 1) as unknown as { simulateTransaction(): Promise<string> }
      ).simulateTransaction(),
    (e) => (e as { code: number }).code === -32004,
  );
  assert.equal(a.calls(), 6);
  const s = fake([]);
  await assert.rejects(() =>
    (
      retryingReads(s.server, 1) as unknown as { sendTransaction(): Promise<void> }
    ).sendTransaction(),
  );
  assert.equal(s.sent(), 1);
  assert.equal(isOverloaded(new Error("HTTP 429 too many requests")), true);
  assert.equal(isOverloaded(new Error("Contract error 10")), false);
});

test("a lagging node's 'Account not found' is retried a few times and then reported as it is", async () => {
  let calls = 0;
  const lagging = {
    async getAccount() {
      calls++;
      if (calls <= 2) throw new Error("Account not found: GABC");
      return "account";
    },
  } as unknown as rpc.Server;
  const wrapped = retryingReads(lagging, 1) as unknown as { getAccount(): Promise<string> };
  assert.equal(await wrapped.getAccount(), "account");
  assert.equal(calls, 3);

  calls = 0;
  const missing = {
    async getAccount() {
      calls++;
      throw new Error("Account not found: GABC");
    },
  } as unknown as rpc.Server;
  const again = retryingReads(missing, 1) as unknown as { getAccount(): Promise<string> };
  await assert.rejects(again.getAccount(), /Account not found/);
  assert.equal(calls, 4, "three retries, then the original error");
});
