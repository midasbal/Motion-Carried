import assert from "node:assert/strict";
import { test } from "node:test";
import { TESTNET } from "@motion-carried/core";
import {
  executeNotes,
  executeWithPageKey,
  executeWithWallet,
  finishExecutorPaste,
  forgetPageKey,
  loadExecute,
  PAGE_KEY_SENTENCE,
  pageKeyFor,
  pageKeyRefusal,
  prepareExecutorPaste,
  requireTypedId,
  whatExecuteDoes,
} from "./execute.js";
import { walletTxSigner } from "./signers.js";
import { fakePool, ID, testApp } from "./test-support.js";

test("on the main network nothing is sent and the section says why, before the pool is asked", async () => {
  const pool = fakePool({});
  const app = testApp(pool, undefined, {
    VITE_NETWORK: "mainnet",
    VITE_POOL_URL: "https://pool.test",
  });
  const out = await loadExecute(app, ID);
  assert.equal(out.kind, "unavailable");
  assert.match(out.kind === "unavailable" ? out.why : "", /only reads from mainnet/);
  assert.deepEqual(pool.calls, []);
});

test("the account that pays must be a G address, and an empty paste is refused, before anything is read", async () => {
  const pool = fakePool({});
  const app = testApp(pool);
  await assert.rejects(
    prepareExecutorPaste(app, ID, "not an address", "x"),
    /G address of the account that pays/,
  );
  await assert.rejects(
    executeWithWallet(app, ID, walletTxSigner({} as never, "nope"), "x"),
    /G address of the account that pays/,
  );
  await assert.rejects(
    finishExecutorPaste(app, ID, { kind: "classic" } as never, "  "),
    /Paste the signed transaction first/,
  );
  assert.deepEqual(pool.calls, []);
});

test("execute is confirmed by typing the proposal's short id, nothing else", () => {
  const plan = {
    kind: "type-id",
    token: "abcdef012345",
    reasons: [],
    warnings: [],
    firstPayees: [],
    typedTail: 8,
  } as const;
  assert.doesNotThrow(() => requireTypedId(plan, " abcdef012345 "));
  assert.throws(
    () => requireTypedId(plan, "abcdef01234"),
    /Type the proposal's short id \(abcdef012345\)/,
  );
  assert.throws(() => requireTypedId(plan, ""), /Nothing was sent/);
});

test("a key made in the page is offered on the test network only and never asks for a secret", async () => {
  assert.equal(pageKeyRefusal(testApp(fakePool({}))), undefined);
  const pool = fakePool({});
  const main = testApp(pool, undefined, { VITE_NETWORK: "mainnet" });
  assert.match(pageKeyRefusal(main) ?? "", /only reads from mainnet/);
  await assert.rejects(executeWithPageKey(main, ID, "x"), /only reads from mainnet/);
  assert.deepEqual(pool.calls, []);
  // The sentence says what the key is and who authorizes the payment.
  assert.match(PAGE_KEY_SENTENCE, /never a signer/);
  assert.match(PAGE_KEY_SENTENCE, /approvals, not the key, authorize/);
});

test("one funded page key serves every try of a page load: a retry asks the faucet for nothing, and a key whose funding failed is funded again, not replaced", async () => {
  forgetPageKey();
  const asked: string[] = [];
  const faucet = async (address: string): Promise<void> => {
    asked.push(address);
  };
  const first = await pageKeyFor(TESTNET, () => undefined, faucet);
  const retry = await pageKeyFor(TESTNET, () => undefined, faucet);
  assert.equal(retry.publicKey(), first.publicKey());
  assert.deepEqual(asked, [first.publicKey()], "one faucet request for the whole load");

  forgetPageKey();
  let fail = true;
  const flaky = async (address: string): Promise<void> => {
    asked.push(address);
    if (fail) throw new Error("the faucet did not answer");
  };
  asked.length = 0;
  await assert.rejects(
    pageKeyFor(TESTNET, () => undefined, flaky),
    /did not answer/,
  );
  fail = false;
  const again = await pageKeyFor(TESTNET, () => undefined, flaky);
  assert.equal(asked.length, 2);
  assert.equal(asked[0], asked[1], "the same key was funded on the second try");
  assert.equal(again.publicKey(), asked[1]);
  forgetPageKey();
});

test("two calls at once fund the page key once, and a key whose account already exists is not funded again", async () => {
  forgetPageKey();
  const asked: string[] = [];
  const faucet = async (address: string): Promise<void> => {
    asked.push(address);
    await new Promise((r) => setTimeout(r, 20));
  };
  const seen: string[] = [];
  const reads = {
    exists: async () => false,
    seen: async (address: string) => void seen.push(address),
  };
  const [a, b] = await Promise.all([
    pageKeyFor(TESTNET, () => undefined, faucet, reads),
    pageKeyFor(TESTNET, () => undefined, faucet, reads),
  ]);
  assert.equal(a.publicKey(), b.publicKey());
  assert.equal(asked.length, 1, "one faucet request for two calls at once");
  assert.deepEqual(seen, [a.publicKey()], "the funded account was waited for before it was used");

  // The faucet made the account but its answer was lost: the next call finds the account and does
  // not ask again (a second ask would be refused as "already exists").
  forgetPageKey();
  asked.length = 0;
  let made = false;
  const lost = async (address: string): Promise<void> => {
    asked.push(address);
    made = true;
    throw new Error("the faucet did not answer");
  };
  const existing = { exists: async () => made, seen: async () => undefined };
  await assert.rejects(
    pageKeyFor(TESTNET, () => undefined, lost, existing),
    /did not answer/,
  );
  const key = await pageKeyFor(TESTNET, () => undefined, lost, existing);
  assert.equal(asked.length, 1, "the account exists, so the faucet was not asked again");
  assert.equal(key.publicKey(), asked[0]);
  forgetPageKey();
});

test("a note of a run that has lines keeps its line breaks and never shows the escape of one, while other control characters are still escaped", () => {
  const [note] = executeNotes([
    "The payee is new, so this counts as a first payment.\nOK Treasury is paid once \u001b[31m",
  ]);
  assert.equal(
    note,
    "The payee is new, so this counts as a first payment.\nOK Treasury is paid once \\u{1b}[31m",
  );
  assert.doesNotMatch(note ?? "", /\\u\{a\}/);
});

test("the execute section says what the proposal does: a rule removal moves no funds, a payout does, both are said", () => {
  const of = (...kinds: string[]) =>
    [{ lines: kinds.map((kind) => ({ kind, text: "" })) }] as unknown as Parameters<
      typeof whatExecuteDoes
    >[0];
  assert.match(
    whatExecuteDoes(of("governance")),
    /change rules, signers or policies and move no funds/,
  );
  assert.doesNotMatch(whatExecuteDoes(of("governance")), /move funds$/);
  assert.equal(whatExecuteDoes(of("payout")), "execute sends transactions that move funds");
  assert.match(whatExecuteDoes(of("payout", "governance")), /move funds and change rules/);
  assert.match(whatExecuteDoes(of("governance", "power")), /move any amount or replace code/);
  assert.match(whatExecuteDoes(of("other")), /does not read as a payment or a rule change/);
});
