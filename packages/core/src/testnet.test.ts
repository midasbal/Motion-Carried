import assert from "node:assert/strict";
import { test } from "node:test";
import { TESTNET } from "./network.js";
import { fundFromFriendbot, newFundedKeypair } from "./testnet.js";

const answers = (...steps: (number | Error)[]): { ask: typeof fetch; calls: string[] } => {
  const calls: string[] = [];
  const queue = [...steps];
  const ask = (async (url: string) => {
    calls.push(String(url));
    const next = queue.shift() ?? 200;
    if (next instanceof Error) throw next;
    return new Response(next === 400 ? "op_already_exists" : "{}", { status: next });
  }) as unknown as typeof fetch;
  return { ask, calls };
};

test("the faucet is asked again after a gateway error and a dropped connection, and the account is the same each time", async () => {
  const { ask, calls } = answers(503, new TypeError("fetch failed"), 200);
  const retries: string[] = [];
  const kp = await newFundedKeypair(TESTNET, {
    fetch: ask,
    waitMs: 1,
    onRetry: (why) => retries.push(why),
  });
  assert.equal(calls.length, 3);
  assert.equal(new Set(calls).size, 1);
  assert.ok(calls[0]?.includes(encodeURIComponent(kp.publicKey())));
  assert.deepEqual(retries, ["HTTP 503", "fetch failed"]);
});

test("an answer that is final is not asked again, and the failure names the account and the status", async () => {
  const { ask, calls } = answers(400, 200);
  await assert.rejects(
    fundFromFriendbot(TESTNET, "GABC", { fetch: ask, waitMs: 1 }),
    /did not fund GABC \(HTTP 400\)/,
  );
  assert.equal(calls.length, 1);
});

test("a try that got no answer may have worked: 'already exists' on the next try is a success", async () => {
  const { ask, calls } = answers(new DOMException("timed out", "TimeoutError"), 400);
  await fundFromFriendbot(TESTNET, "GABC", { fetch: ask, waitMs: 1 });
  assert.equal(calls.length, 2);
});

test("the faucet gives up after the attempts and says the last reason", async () => {
  const { ask, calls } = answers(503, 503, 502);
  await assert.rejects(
    fundFromFriendbot(TESTNET, "GABC", { fetch: ask, waitMs: 1, attempts: 3 }),
    /HTTP 502/,
  );
  assert.equal(calls.length, 3);
});

test("each request carries its own time limit", async () => {
  let signal: AbortSignal | undefined;
  const ask = (async (_url: string, init?: RequestInit) => {
    signal = init?.signal ?? undefined;
    return new Response("{}");
  }) as unknown as typeof fetch;
  await fundFromFriendbot(TESTNET, "GABC", { fetch: ask });
  assert.ok(signal);
});
