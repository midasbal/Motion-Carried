import assert from "node:assert/strict";
import { test } from "node:test";
import { RpcDidNotAnswer, TESTNET } from "@motion-carried/core";
import { rpcChain } from "./chain.js";
import { FALLBACK_NOTE_SECONDS, failover, nodeDidNotAnswer } from "./failover.js";

const FIRST = "https://rpc-one.example";
const SECOND = "https://rpc-two.example";

/** A stand-in node that records every call and answers or fails as told. */
function node(name: string, calls: string[], behave: (method: string, n: number) => unknown) {
  let n = 0;
  const ask = (method: string) => async () => {
    n += 1;
    calls.push(`${name}.${method}`);
    const out = behave(method, n);
    if (out instanceof Error) throw out;
    return out;
  };
  return {
    getLatestLedger: ask("getLatestLedger"),
    getLedgerEntries: ask("getLedgerEntries"),
    simulateTransaction: ask("simulateTransaction"),
    sendTransaction: ask("sendTransaction"),
  } as never;
}

const stalled = () => new RpcDidNotAnswer("simulateTransaction", 30);
const pair = (first: never, second?: never, secondUrl: string | undefined = SECOND) =>
  failover({
    first,
    firstUrl: FIRST,
    ...(second ? { second, secondUrl: secondUrl ?? SECOND } : {}),
    now: () => 1000,
  });

test("a first node that stalls and a second that answers: the read is asked again, whole, on the second", async () => {
  const calls: string[] = [];
  const nodes = pair(
    node("one", calls, () => stalled()),
    node("two", calls, () => "answer"),
  );
  const out = await nodes.run(async (s) => {
    await (s as never as { simulateTransaction(): Promise<unknown> }).simulateTransaction();
    return "done";
  });
  assert.equal(out, "done");
  assert.deepEqual(calls, ["one.simulateTransaction", "two.simulateTransaction"]);
  const said = nodes.notes(1000).join(" ");
  assert.match(said, /rpc-one\.example/);
  assert.match(said, /rpc-two\.example/);
  assert.match(said, /second \(rpc-two\.example\) did/);
});

test("a sequence is never mixed: if the first node answered the first call and stalled on the next, every call is asked again on the second", async () => {
  const calls: string[] = [];
  const nodes = pair(
    node("one", calls, (method) => (method === "getLatestLedger" ? { sequence: 10 } : stalled())),
    node("two", calls, (method) => (method === "getLatestLedger" ? { sequence: 11 } : "entries")),
  );
  const seen: unknown[] = [];
  const result = await nodes.run(async (s) => {
    const server = s as never as {
      getLatestLedger(): Promise<{ sequence: number }>;
      getLedgerEntries(): Promise<string>;
    };
    const ledger = await server.getLatestLedger();
    const entries = await server.getLedgerEntries();
    seen.push(ledger.sequence);
    return { ledger: ledger.sequence, entries };
  });
  assert.deepEqual(
    result,
    { ledger: 11, entries: "entries" },
    "the ledger and its entries are one node's",
  );
  assert.deepEqual(calls, [
    "one.getLatestLedger",
    "one.getLedgerEntries",
    "two.getLatestLedger",
    "two.getLedgerEntries",
  ]);
  assert.deepEqual(seen, [11], "the first node's ledger was thrown away with its sequence");
});

test("both nodes failing says so in one sentence naming both, and keeps the first failure as the cause", async () => {
  const nodes = pair(
    node("one", [], () => stalled()),
    node("two", [], () => new Error("fetch failed")),
  );
  await assert.rejects(
    nodes.run((s) => (s as never as { getLatestLedger(): Promise<unknown> }).getLatestLedger()),
    (e: Error) => {
      assert.match(e.message, /Neither Soroban RPC answered/);
      assert.match(e.message, /first \(rpc-one\.example\)/);
      assert.match(e.message, /second \(rpc-two\.example\)/);
      assert.ok(e.cause instanceof RpcDidNotAnswer);
      return true;
    },
  );
  assert.match(nodes.notes(1000).join(" "), /Neither Soroban RPC answered/);
});

test("a contract's own refusal and a missing entry are answers, not a node that did not answer: no second ask", async () => {
  for (const e of [
    new Error("Contract error 10"),
    Object.assign(new Error("not found"), { response: { status: 404 } }),
  ]) {
    const calls: string[] = [];
    const nodes = pair(
      node("one", calls, () => e),
      node("two", calls, () => "answer"),
    );
    await assert.rejects(
      nodes.run((s) => (s as never as { getLatestLedger(): Promise<unknown> }).getLatestLedger()),
      (got: Error) => got === e,
    );
    assert.deepEqual(calls, ["one.getLatestLedger"]);
    assert.deepEqual(nodes.notes(1000), []);
  }
});

test("a second node that is the first under another spelling is no second node: the first failure stands and nothing says a fallback happened", async () => {
  const calls: string[] = [];
  const nodes = pair(
    node("one", calls, () => stalled()),
    node("two", calls, () => "answer"),
    "HTTPS://RPC-ONE.example:443/",
  );
  await assert.rejects(
    nodes.run((s) => (s as never as { getLatestLedger(): Promise<unknown> }).getLatestLedger()),
    RpcDidNotAnswer,
  );
  assert.deepEqual(calls, ["one.getLatestLedger"]);
  assert.equal(nodes.hosts.second, undefined);
  assert.deepEqual(nodes.notes(1000), []);
});

test("nothing is sent through a read sequence, on either node: a send that may have landed is never offered to a second node", async () => {
  const calls: string[] = [];
  const nodes = pair(
    node("one", calls, () => stalled()),
    node("two", calls, () => "answer"),
  );
  await assert.rejects(
    nodes.run((s) => (s as never as { sendTransaction(): Promise<unknown> }).sendTransaction()),
    /never sent through the second-node path/,
  );
  assert.deepEqual(calls, [], "no node was asked to send");
});

test("a note is kept for an hour and then forgotten, and the notes are few", async () => {
  let t = 1000;
  const nodes = failover({
    first: node("one", [], () => stalled()),
    firstUrl: FIRST,
    second: node("two", [], () => "answer"),
    secondUrl: SECOND,
    now: () => t,
  });
  for (let i = 0; i < 8; i++) {
    await nodes.run((s) =>
      (s as never as { getLatestLedger(): Promise<unknown> }).getLatestLedger(),
    );
  }
  assert.equal(nodes.notes(t).length, 5);
  t += FALLBACK_NOTE_SECONDS + 1;
  assert.deepEqual(nodes.notes(t), []);
});

test("what counts as a node that did not answer", () => {
  assert.equal(nodeDidNotAnswer(stalled()), true);
  assert.equal(nodeDidNotAnswer(new Error("fetch failed")), true);
  assert.equal(nodeDidNotAnswer(Object.assign(new Error("x"), { code: "ECONNREFUSED" })), true);
  assert.equal(nodeDidNotAnswer(new Error("Contract error 10")), false);
});

test("the pool's chain reads through the pair: a first node that stalls on the ledger read is answered by the second, and the health alerts say so", async () => {
  const calls: string[] = [];
  const nodes = pair(
    node("one", calls, () => stalled()),
    node("two", calls, () => ({ sequence: 4242, oldestLedger: 7 })),
  );
  const chain = rpcChain({ network: TESTNET, nodes });
  assert.equal(await chain.ledger(), 4242);
  assert.deepEqual(calls, ["one.getLatestLedger", "two.getLatestLedger"]);
  assert.match(chain.notes?.(1000).join(" ") ?? "", /second \(rpc-two\.example\) did/);
});
