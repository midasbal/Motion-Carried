import assert from "node:assert/strict";
import { test } from "node:test";
import type { rpc } from "@stellar/stellar-sdk";
import {
  assertServesNetwork,
  isTransient,
  MAINNET,
  RPC_CALL_TIMEOUT_MS,
  RpcDidNotAnswer,
  retryingReads,
  TESTNET,
} from "./network.js";
import { NodeBehind } from "./read-after-write.js";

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
  assert.equal(isTransient(new Error("HTTP 429 too many requests")), true);
  assert.equal(isTransient(new Error("Contract error 10")), false);
  assert.equal(isTransient(new Error("The RPC answered 503")), true);
  assert.equal(isTransient(new Error("Horizon answered 429 for /accounts/G")), true);
  assert.equal(isTransient(new Error("Horizon answered 400 for /accounts/G")), false);
  const timeout = new Error("The operation was aborted due to timeout");
  timeout.name = "TimeoutError";
  assert.equal(isTransient(timeout), true, "a request that timed out is worth one more try");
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

/** What axios throws for an HTTP failure and for a dropped connection. */
const http = (status: number): Error =>
  Object.assign(new Error(`Request failed with status code ${status}`), {
    isAxiosError: true,
    response: { status },
  });
const socket = (code: string, message: string): Error =>
  Object.assign(new Error(message), { isAxiosError: true, code });

test("the transient failures a gateway and a flaky connection produce are told apart from real answers", () => {
  for (const status of [408, 425, 429, 500, 502, 503, 504]) {
    assert.equal(isTransient(http(status)), true, `HTTP ${status}`);
    // the same failure when only its message survived
    assert.equal(isTransient(new Error(`Request failed with status code ${status}`)), true);
  }
  for (const [code, message] of [
    ["ECONNRESET", "read ECONNRESET"],
    ["ETIMEDOUT", "connect ETIMEDOUT 34.1.2.3:443"],
    ["EAI_AGAIN", "getaddrinfo EAI_AGAIN soroban-testnet.stellar.org"],
    ["ECONNABORTED", "timeout of 10000ms exceeded"],
  ] as const) {
    assert.equal(isTransient(socket(code, message)), true, code);
  }
  for (const message of ["socket hang up", "fetch failed", "Network Error"]) {
    assert.equal(isTransient(new Error(message)), true, message);
  }
  // fetch wraps the socket error as its cause
  assert.equal(
    isTransient(new Error("request", { cause: socket("ECONNRESET", "read ECONNRESET") })),
    true,
  );
  assert.equal(isTransient({ code: -32004, message: "preflight queue full" }), true);
  // real answers are never repeated
  for (const e of [
    http(400),
    http(401),
    http(404),
    new Error("Account not found: GABC"),
    new Error("HostError: Error(Contract, #3000)"),
    new Error("Request failed with status code 4040"),
    "plain text",
    undefined,
  ]) {
    assert.equal(isTransient(e), false, String(e));
  }
});

test("a gateway's 503 and a reset connection are retried by every read, and a send is still never repeated", async () => {
  let reads = 0;
  const flaky = {
    async getFeeStats() {
      reads++;
      if (reads <= 2) throw http(503);
      return { sorobanInclusionFee: { p90: "123" } };
    },
    async getNetwork() {
      reads++;
      if (reads <= 5) throw socket("ECONNRESET", "read ECONNRESET");
      return { passphrase: "x" };
    },
    async getHealth() {
      throw http(404);
    },
    async sendTransaction() {
      reads++;
      throw http(503);
    },
  } as unknown as rpc.Server;
  const wrapped = retryingReads(flaky, 1) as unknown as Record<string, () => Promise<unknown>>;
  assert.deepEqual(await wrapped.getFeeStats?.(), { sorobanInclusionFee: { p90: "123" } });
  assert.equal(reads, 3, "two failures, then the answer");
  assert.deepEqual(await wrapped.getNetwork?.(), { passphrase: "x" });
  assert.equal(reads, 6);
  await assert.rejects(() => wrapped.getHealth?.() as Promise<unknown>, /status code 404/);
  const before = reads;
  await assert.rejects(() => wrapped.sendTransaction?.() as Promise<unknown>, /status code 503/);
  assert.equal(reads, before + 1, "the send went out once");
});

test("an RPC that serves another network than the one asked for is refused before anything is read from it", async () => {
  const serving = (passphrase: string) =>
    ({ getNetwork: async () => ({ passphrase }) }) as unknown as rpc.Server;
  await assertServesNetwork(serving(TESTNET.passphrase), TESTNET);
  await assert.rejects(
    assertServesNetwork(serving(MAINNET.passphrase), TESTNET),
    /serves .*not .*testnet/is,
  );
});

test("the SDK's own TypeError for an empty node reply is a no-answer, and a TypeError of ours is not", () => {
  const fromSdk = new TypeError("Cannot convert undefined or null to object");
  fromSdk.stack = `TypeError: Cannot convert undefined or null to object
    at hasOwnProperty (<anonymous>)
    at postObject (file:///repo/node_modules/@stellar/stellar-sdk/lib/esm/rpc/jsonrpc.js:12:7)`;
  assert.equal(isTransient(fromSdk), true);
  const ours = new TypeError("Cannot convert undefined or null to object");
  ours.stack =
    "TypeError: Cannot convert undefined or null to object\n    at planSomething (file:///repo/packages/core/dist/x.js:1:1)";
  assert.equal(isTransient(ours), false);
});

test("a read the node never answers fails with one sentence naming the method, and is not repeated", async () => {
  let asked = 0;
  const silent = {
    async getLedgerEntries() {
      asked++;
      return new Promise(() => undefined);
    },
    async sendTransaction() {
      return "sent";
    },
  } as unknown as rpc.Server;
  const server = retryingReads(silent, 1, {}, 40) as unknown as {
    getLedgerEntries(): Promise<unknown>;
    sendTransaction(): Promise<string>;
  };
  await assert.rejects(
    server.getLedgerEntries(),
    (e) =>
      e instanceof RpcDidNotAnswer &&
      e.method === "getLedgerEntries" &&
      /^The Soroban RPC did not answer getLedgerEntries within 0 seconds, so the read was stopped\. A read changes nothing/.test(
        e.message,
      ),
  );
  assert.equal(asked, 1, "a silent node is not asked again");
  assert.equal(await server.sendTransaction(), "sent", "a send has no time limit");
  assert.equal(RPC_CALL_TIMEOUT_MS, 30_000);
});

test("the time limit is on each raw ask inside the hold for a node that is behind, not on the whole hold", async () => {
  const slowAsk = (ms: number) => new Promise((r) => setTimeout(r, ms).unref());
  const make = (url: string, askMs: number) => {
    const node = {
      serverURL: url,
      async _getTransaction() {
        return { status: "SUCCESS", ledger: 100 };
      },
      async _getLedgerEntries() {
        await slowAsk(askMs);
        return { latestLedger: 50, entries: [] };
      },
      async getLedgerEntries() {
        return (this as unknown as { _getLedgerEntries(): Promise<unknown> })._getLedgerEntries();
      },
    };
    const server = retryingReads(
      node as unknown as rpc.Server,
      1,
      { pausesMs: [1, 1, 1], pause: async () => undefined },
      40,
    ) as unknown as { getLedgerEntries(): Promise<unknown> };
    return { node, server };
  };
  // A transaction landed in ledger 100, the node answers from ledger 50: every ask takes 15 ms, the
  // four asks of the hold take 60 ms in all, longer than the 40 ms limit of one ask.
  const behind = make("http://held-behind.test", 15);
  await (behind.node as unknown as { _getTransaction(): Promise<unknown> })._getTransaction();
  await assert.rejects(behind.server.getLedgerEntries(), (e) => {
    assert.ok(e instanceof NodeBehind, `the hold ended as ${String(e)}`);
    return true;
  });
  // One ask that never comes back is still limited, with the sentence naming the method.
  const silent = make("http://held-silent.test", 10_000);
  await (silent.node as unknown as { _getTransaction(): Promise<unknown> })._getTransaction();
  await assert.rejects(
    silent.server.getLedgerEntries(),
    (e) => e instanceof RpcDidNotAnswer && e.method === "getLedgerEntries",
  );
});

test("a read the node never answers is asked again as often as the caller allows, never a send, and the last failure says how often", async () => {
  let asked = 0;
  let sent = 0;
  let silentFor = 1;
  const node = {
    async getLatestLedger() {
      asked++;
      if (silentFor-- > 0) return new Promise(() => undefined);
      return { sequence: 7 };
    },
    async sendTransaction() {
      sent++;
      return new Promise(() => undefined);
    },
  } as unknown as rpc.Server;
  const patient = retryingReads(node, 1, {}, 30, 1) as unknown as {
    getLatestLedger(): Promise<{ sequence: number }>;
  };
  assert.deepEqual(await patient.getLatestLedger(), { sequence: 7 });
  assert.equal(asked, 2, "silent once, answered the second time");
  // Silent every time: two asks in all, then one sentence that says so.
  asked = 0;
  silentFor = 99;
  await assert.rejects(
    patient.getLatestLedger(),
    (e) =>
      e instanceof RpcDidNotAnswer &&
      e.asks === 2 &&
      /did not answer getLatestLedger within 0 seconds \(asked 2 times\), so the read was stopped/.test(
        e.message,
      ),
  );
  assert.equal(asked, 2);
  // Without the allowance a silent node is asked once, as before.
  asked = 0;
  const strict = retryingReads(node, 1, {}, 30) as unknown as {
    getLatestLedger(): Promise<unknown>;
  };
  await assert.rejects(
    strict.getLatestLedger(),
    (e) => e instanceof RpcDidNotAnswer && e.asks === 1,
  );
  assert.equal(asked, 1);
  assert.equal(sent, 0);
});
