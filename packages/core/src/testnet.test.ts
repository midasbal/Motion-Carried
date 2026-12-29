import assert from "node:assert/strict";
import { test } from "node:test";
import { isTransient, TESTNET } from "./network.js";
import {
  createHorizon,
  FaucetAlreadyFunded,
  fundFromFriendbot,
  HORIZON_TIMEOUT_MS,
  newFundedKeypair,
} from "./testnet.js";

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

const bodies = (
  ...steps: (readonly [number, string] | Error)[]
): { ask: typeof fetch; calls: number } => {
  const queue = [...steps];
  const state = { calls: 0 };
  const ask = (async () => {
    state.calls += 1;
    const next = queue.shift() ?? ([200, "{}"] as const);
    if (next instanceof Error) throw next;
    return new Response(next[1], { status: next[0] });
  }) as unknown as typeof fetch;
  return {
    ask,
    get calls() {
      return state.calls;
    },
  };
};

const ALREADY_FUNDED = '{"detail":"account already funded to starting balance"}';

test("a try that ran past its time limit and then met 'already funded' is a success, with no failure reported", async () => {
  const asked = bodies(new DOMException("timed out", "TimeoutError"), [400, ALREADY_FUNDED]);
  const answer = await fundFromFriendbot(TESTNET, "GABC", { fetch: asked.ask, waitMs: 1 });
  assert.deepEqual(answer, {});
  assert.equal(asked.calls, 2);
});

test("'already funded' on the first try is the already-funded answer, and a 400 about anything else is still a failure", async () => {
  const funded = bodies([400, ALREADY_FUNDED]);
  await assert.rejects(
    fundFromFriendbot(TESTNET, "GABC", { fetch: funded.ask, waitMs: 1 }),
    (e: unknown) =>
      e instanceof FaucetAlreadyFunded && /did not fund GABC \(HTTP 400\)/.test(String(e)),
  );
  const refused = bodies([400, '{"detail":"invalid address"}']);
  await assert.rejects(
    fundFromFriendbot(TESTNET, "GABC", { fetch: refused.ask, waitMs: 1 }),
    (e: unknown) =>
      !(e instanceof FaucetAlreadyFunded) && /did not fund GABC \(HTTP 400\)/.test(String(e)),
  );
  const timedOutThenRefused = bodies(new DOMException("timed out", "TimeoutError"), [
    400,
    '{"detail":"invalid address"}',
  ]);
  await assert.rejects(
    fundFromFriendbot(TESTNET, "GABC", { fetch: timedOutThenRefused.ask, waitMs: 1 }),
    /did not fund GABC \(HTTP 400\)/,
  );
});

test("the faucet's answer names the transaction that funded the account, and nothing else of it", async () => {
  const hash = "c".repeat(64);
  const named = bodies([200, JSON.stringify({ successful: true, hash, envelope_xdr: "AAAA" })]);
  assert.deepEqual(await fundFromFriendbot(TESTNET, "GABC", { fetch: named.ask }), { hash });
  const odd = bodies([200, JSON.stringify({ hash: "not a hash" })]);
  assert.deepEqual(await fundFromFriendbot(TESTNET, "GABC", { fetch: odd.ask }), {});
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

test("every Horizon request has a 30 second limit and a request past it fails with one sentence that counts as no answer", async () => {
  const horizon = createHorizon(TESTNET);
  assert.equal(horizon.httpClient.defaults.timeout, HORIZON_TIMEOUT_MS);
  assert.equal(HORIZON_TIMEOUT_MS, 30_000);
  // A server that never answers ends in the client's own timeout error; stand in for that answer.
  horizon.httpClient.defaults.adapter = () =>
    Promise.reject(
      Object.assign(new Error("timeout of 30000ms exceeded"), { code: "ECONNABORTED" }),
    );
  const failure = await horizon.loadAccount(`G${"A".repeat(55)}`).then(
    () => undefined,
    (e: unknown) => e,
  );
  assert.ok(failure instanceof Error, "the read failed");
  assert.match(failure.message, /Horizon service did not answer within 30 seconds/);
  assert.ok(isTransient(failure), "a caller treats it as a network that did not answer");
});
