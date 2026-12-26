import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAINNET,
  parseClassicSignerLine,
  RentStopped,
  TESTNET,
  TransactionUnknown,
} from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import { parseReplacements } from "./drill.js";
import type { AppEnv } from "./env.js";
import { type RentPlan, rentConfirmation, rentStopText, rentSubject, sendRent } from "./rent.js";

const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 7));
const ACCOUNT = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 9));

const plan = (over: Partial<RentPlan> = {}): RentPlan => ({
  kind: "extend",
  address: CONTRACT,
  text: "plan",
  code: "1a2b3c4d",
  price: "0.5 XLM",
  entries: ["a", "b"],
  horizonDays: 100,
  mostCharged: 1n,
  ...over,
});

test("a contract address is a rent subject; a classic account has no rent; anything else is refused in a sentence", () => {
  assert.deepEqual(rentSubject(` ${CONTRACT} `), { address: CONTRACT });
  assert.match((rentSubject(ACCOUNT) as { problem: string }).problem, /no rent/);
  assert.match((rentSubject("nonsense") as { problem: string }).problem, /contract address/);
});

test("the confirmation names the entries, the horizon and the price", () => {
  assert.equal(rentConfirmation(plan()), `Extend 2 entries of ${CONTRACT} to 100 days for 0.5 XLM`);
  assert.equal(
    rentConfirmation(plan({ kind: "restore", entries: ["a"], price: "0.004 XLM" })),
    `Restore 1 entry of ${CONTRACT} for 0.004 XLM`,
  );
});

test("nothing is sent without the plan's own code, and never on the main network", async () => {
  const testnet = { network: TESTNET } as unknown as AppEnv;
  await assert.rejects(sendRent(testnet, plan(), "wrongcode"), /does not match.*Nothing was sent/s);
  const mainnet = { network: MAINNET } as unknown as AppEnv;
  await assert.rejects(
    sendRent(mainnet, plan(), "1a2b3c4d"),
    new Error(
      "Signing and submitting are disabled on mainnet. This product only reads from mainnet.",
    ),
  );
});

test("replacement signers are read by the reader the command line uses: the same lines are taken and the same refused", () => {
  assert.deepEqual(parseReplacements(`${ACCOUNT}\n${ACCOUNT}:3\n\n`), [
    { key: ACCOUNT, weight: 1 },
    { key: ACCOUNT, weight: 3 },
  ]);
  for (const line of [
    `${ACCOUNT}:1e1`,
    `${ACCOUNT}:0x10`,
    `${ACCOUNT}:3.0`,
    `${ACCOUNT}:0`,
    `${ACCOUNT}:256`,
    `${ACCOUNT}:x`,
  ]) {
    assert.equal(parseClassicSignerLine(line).kind, "refused", line);
    assert.throws(
      () => parseReplacements(line),
      (e: Error) => {
        assert.equal(e.message, (parseClassicSignerLine(line) as { problem: string }).problem);
        return true;
      },
      line,
    );
  }
  assert.throws(
    () => parseReplacements("alice"),
    /not a replacement signer: this page holds no keys by name/,
  );
  assert.throws(() => parseReplacements("alice:2"), /holds no keys by name/);
  // What the page once took by reading the weight loosely, or by ignoring what followed it.
  assert.throws(() => parseReplacements(`${ACCOUNT}:1:2`), /holds no keys by name/);
});

test("a send that stopped part way says what landed, that nothing more was sent, and that the plan is dropped, in words for a page", () => {
  const hash = "ab".repeat(32);
  const stopped = new RentStopped(
    "extension",
    [hash],
    3,
    new TransactionUnknown("cd".repeat(32), 80, 120),
  );
  const text = rentStopText(stopped);
  assert.match(text, /1 of 3 transactions landed/);
  assert.ok(text.includes(`https://stellar.expert/explorer/testnet/tx/${hash}`));
  assert.ok(text.includes("cd".repeat(32)), "the transaction whose result is not known is named");
  assert.match(text, /Nothing more was sent/);
  assert.match(text, /ask for the plan again/);
  assert.doesNotMatch(text, /Run the same command again/, "a page has no command to run");
  const none = rentStopText(new RentStopped("restore", [], 2, new Error("the node was busy")));
  assert.match(none, /none of its transactions landed/);
  assert.match(none, /the node was busy/);
});
