import assert from "node:assert/strict";
import { test } from "node:test";
import { MAINNET, RentStopped, TESTNET, TransactionUnknown } from "@motion-carried/core";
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
  await assert.rejects(sendRent(mainnet, plan(), "1a2b3c4d"), /disabled|only reads|test network/i);
});

test("replacement signers are G addresses with a whole weight from 1 to 255", () => {
  assert.deepEqual(parseReplacements(`${ACCOUNT}\n${ACCOUNT}:3\n\n`), [
    { key: ACCOUNT, weight: 1 },
    { key: ACCOUNT, weight: 3 },
  ]);
  assert.throws(() => parseReplacements("alice"), /not a replacement signer/);
  assert.throws(() => parseReplacements(`${ACCOUNT}:0`), /from 1 to 255/);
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
