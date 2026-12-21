import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { MAINNET, TESTNET } from "../network.js";
import { createClassicPayout } from "./create.js";
import type { Proposal } from "./model.js";
import { NATIVE_UNITS, screenOfProposal, viewOfProposal } from "./screen.js";

const proposal = (): Proposal =>
  createClassicPayout({
    account: Keypair.random().publicKey(),
    creator: Keypair.random().publicKey(),
    accountSequence: "100",
    lines: [{ to: Keypair.random().publicKey(), amount: "12.5" }],
    networkPassphrase: TESTNET.passphrase,
    network: "testnet",
    now: 1_800_000_000,
  });

test("with no readers the view shows only what the proposal holds and says nothing failed", async () => {
  const p = proposal();
  const screen = await screenOfProposal(undefined, TESTNET, p);
  assert.equal(screen.stateFailed, false);
  assert.deepEqual(screen.notes, []);
  assert.equal(screen.view.id, p.id);
  assert.equal(screen.view.revalidation, undefined);
  assert.equal((await viewOfProposal(undefined, MAINNET, p)).id, p.id);
});

test("a chain that cannot be read is said, and the view is marked as unchecked", async () => {
  const p = proposal();
  const horizon = {
    loadAccount: async () => {
      throw new Error("down");
    },
  };
  const screen = await screenOfProposal({ horizon: horizon as never }, TESTNET, p);
  assert.equal(screen.stateFailed, true);
  assert.match(screen.notes[0] ?? "", /Could not read the treasury from the chain \(down\)/);
  assert.match(screen.notes[0] ?? "", /NOT checked/);
});

test("the network's own asset is written in XLM with seven places before anything is read", () => {
  assert.deepEqual(Object.values(NATIVE_UNITS), [{ symbol: "XLM", decimals: 7 }]);
  assert.ok(StrKey.isValidContract(Object.keys(NATIVE_UNITS)[0] as string));
});
