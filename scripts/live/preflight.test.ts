import assert from "node:assert/strict";
import { test } from "node:test";
import {
  codeKey,
  type EntryHealth,
  MAINNET,
  STANDING_ORDER_WASM_HASH,
  TESTNET,
} from "@motion-carried/core";
import type { rpc } from "@stellar/stellar-sdk";
import {
  type Probe,
  type Reviver,
  readShared,
  reviveShared,
  sharedProblem,
  unreachableProblem,
} from "./preflight.js";

const answers = (what: string): Probe => ({ what, run: async () => "ok" });
const silent = (what: string, why: string): Probe => ({
  what,
  run: async () => {
    throw new Error(why);
  },
});

test("when everything answers there is nothing to say", async () => {
  assert.equal(await unreachableProblem([answers("the faucet"), answers("Horizon")]), undefined);
});

test("the first thing that does not answer is named in one sentence with the likely cause", async () => {
  const text = await unreachableProblem([
    answers("the faucet"),
    silent("Horizon", "fetch failed"),
    silent("the Soroban RPC", "timeout"),
  ]);
  assert.match(
    text ?? "",
    /^The test network cannot be reached from this machine: Horizon did not answer \(fetch failed\)\./,
  );
  assert.match(text ?? "", /HTTP_PROXY/);
  assert.doesNotMatch(text ?? "", /Soroban RPC/);
});

const entry = (label: string, state: EntryHealth["state"]): EntryHealth => ({
  label,
  kind: "contract-instance",
  role: "policy",
  keyXdr: label,
  state,
});

test("shared contracts that are live are fine, expiring ones too", () => {
  assert.equal(sharedProblem([entry("a", "live"), entry("b", "expiring")]), undefined);
});

test("a shared contract the network no longer holds says it was probably reset and what needs updating", () => {
  const text = sharedProblem([entry("threshold policy (instance)", "missing"), entry("b", "live")]);
  assert.match(text ?? "", /no longer holds threshold policy \(instance\): it was probably reset/);
  assert.match(text ?? "", /pinned in the product need updating/);
});

test("an archived shared contract says it can be restored by anyone", () => {
  const text = sharedProblem([entry("spending limit policy (code)", "archived")]);
  assert.match(
    text ?? "",
    /spending limit policy \(code\) on the test network is archived; anyone can restore it/,
  );
  assert.match(
    text ?? "",
    /carried restore CC3CEYQAP6NPNFIYSWL5MVZRCPJZGWX4XO7WDEJOUVGO2FZX5OONYPA5 --key NAME/,
  );
});

test("the standing order policy is a shared contract the run checks, and its restore command names it", () => {
  const text = sharedProblem([
    entry("standing order policy (instance)", "archived"),
    entry("standing order policy (code)", "archived"),
  ]);
  assert.match(text ?? "", /standing order policy \(instance\), standing order policy \(code\)/);
  const commands = (text ?? "").match(/carried restore C[A-Z0-9]{55} --key NAME/g) ?? [];
  assert.deepEqual(commands, [
    "carried restore CD52FNCPNXNVLVORXSEAFEKERU2UPPUPCH5SFGXJAUVR2OQSAOZBZ2VM --key NAME",
  ]);
});

test("when the node reports no code for the standing order policy, the product's own pin of its code is the one read", async () => {
  // A node that holds no instance entry for any shared contract and no restorable entry either.
  const asked: string[] = [];
  const server = {
    getLedgerEntries: async (...keys: { toXDR: (f: "base64") => string }[]) => {
      asked.push(...keys.map((k) => k.toXDR("base64")));
      return { entries: [], latestLedger: 1_000 };
    },
    simulateTransaction: async () => ({ error: "HostError: missing entry to restore" }),
  } as unknown as rpc.Server;
  const entries = await readShared(server, TESTNET);
  const code = entries.find((e) => e.label === "standing order policy (code)");
  assert.ok(code, "the code entry of the standing order policy is among those read");
  assert.equal(code.keyXdr, codeKey(STANDING_ORDER_WASM_HASH).toXDR("base64"));
  assert.ok(asked.includes(code.keyXdr), "and the network was asked for exactly that entry");
});

const reviver = (over: Partial<Reviver> = {}) => {
  const calls: string[] = [];
  const r: Reviver = {
    restore: async (entries) => {
      calls.push(`restore ${entries.map((e) => e.label).join("+")}`);
      return { fee: 66_000_000n, hashes: ["aa11"] };
    },
    extend: async (entries, days) => {
      calls.push(`extend ${entries.map((e) => e.label).join("+")} ${days}`);
      return { fee: 480_000_000n, hashes: ["bb22"], liveUntil: 6_900_000 };
    },
    ...over,
  };
  return { r, calls };
};
const oneArchived = [entry("weighted threshold policy (code)", "archived"), entry("b", "live")];

test("an archived shared entry is restored and extended, and one line says what and what it cost", async () => {
  const { r, calls } = reviver();
  const { line, spent } = await reviveShared(TESTNET, oneArchived, r);
  assert.deepEqual(calls, [
    "restore weighted threshold policy (code)",
    "extend weighted threshold policy (code) 45",
  ]);
  assert.match(line, /^Restored weighted threshold policy \(code\), archived on the test network/);
  assert.match(
    line,
    /restore fee 6\.6 XLM, transaction aa11, extended to 45 days \(live until ledger 6900000\) for 48 XLM, transaction bb22\. Paid by the run's root account: 54\.6 XLM\.$/,
  );
  assert.equal(spent, 546_000_000n, "what the run's root paid is counted");
});

test("a restore that fails stops with a sentence; a failed extension only says so", async () => {
  const failing = reviver({
    restore: async () => {
      throw new Error("the account cannot pay");
    },
  });
  await assert.rejects(
    reviveShared(TESTNET, oneArchived, failing.r),
    /is archived; anyone can restore it, .* could not: the account cannot pay/,
  );
  const short = reviver({
    extend: async () => {
      throw new Error("timeout");
    },
  });
  assert.match((await reviveShared(TESTNET, oneArchived, short.r)).line, /minimum only.*timeout/);
});

test("nothing is ever restored off the test network", async () => {
  const { r, calls } = reviver();
  await assert.rejects(reviveShared(MAINNET, oneArchived, r), /is archived/);
  assert.deepEqual(calls, []);
});
