import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, StrKey, TransactionBuilder } from "@stellar/stellar-sdk";
import { MAINNET, TESTNET } from "../network.js";
import { renderView } from "../render/proposal.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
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

test("an executed proposal says it ran and which approvals the transaction carried, and judges nothing", async () => {
  const [inside, outside] = [Keypair.random(), Keypair.random()];
  const drafted = proposal();
  const chunk = drafted.chunks[0];
  assert.ok(chunk && "txXdr" in chunk.signable);
  const landed = TransactionBuilder.fromXDR(chunk.signable.txXdr, TESTNET.passphrase);
  landed.sign(inside);
  const approval = (key: Keypair) => ({
    chunk: 0,
    signer: key.publicKey(),
    createdAt: 1_800_000_001,
    data: {
      scheme: "classic" as const,
      signature: { publicKey: key.publicKey(), signature: "AA==" },
    },
  });
  const p: Proposal = {
    ...drafted,
    status: "executed",
    chunks: [{ ...chunk, state: "executed", txHash: "ab".repeat(32), ledger: 7 }],
    approvals: [approval(inside), approval(outside)],
  };
  const horizon = {
    loadAccount: async () => assert.fail("today's account says nothing about a payment that ran"),
    transactions: () => ({
      transaction: () => ({ call: async () => ({ envelope_xdr: landed.toXDR() }) }),
    }),
  };
  const screen = await screenOfProposal({ horizon: horizon as never }, TESTNET, p);
  const text = renderView(screen.view);
  assert.match(text, new RegExp(`Executed in transaction ${"ab".repeat(32)} \\(ledger 7\\)`));
  assert.match(
    text,
    new RegExp(`${inside.publicKey()}  1 chunk\\(s\\), in the transaction that ran`),
  );
  assert.match(
    text,
    new RegExp(`${outside.publicKey()}  1 chunk\\(s\\), not in the transaction that ran`),
  );
  assert.doesNotMatch(text, /counts:|Checked against the chain now|Expires|from now/);

  const unread = renderView((await screenOfProposal(undefined, TESTNET, p)).view);
  assert.match(unread, /1 chunk\(s\), given before it ran/);
});

test("the creator of a proposal is written as every other signer is: a passkey by its fingerprint and the name this browser gave it, not as the stored string", async () => {
  const key = new Uint8Array(65 + 16).fill(9);
  key[0] = 0x04;
  const hex = Array.from(key, (b) => b.toString(16).padStart(2, "0")).join("");
  const creator = `external:${TESTNET_CONTRACTS.webauthnVerifier}:${hex}`;
  const p = { ...proposal(), creator };
  const view = (await screenOfProposal(undefined, TESTNET, p)).view;
  const bare = renderView(view, { signerNames: {} });
  const line = /created by (.*)/.exec(bare)?.[1] ?? "";
  assert.match(
    line,
    /^passkey [0-9a-f]{8} \[check [0-9a-f]{5} [0-9a-f]{5} [0-9a-f]{5} [0-9a-f]{5}\]$/,
  );
  assert.doesNotMatch(bare, /external:/);
  const fingerprint = /^passkey ([0-9a-f]{8})/.exec(line)?.[1] ?? "";
  const named = renderView(view, {
    signerNames: { byKeyData: new Map([[hex, "my laptop"]]) },
  });
  assert.match(named, new RegExp(`created by my laptop \\(passkey ${fingerprint}\\) \\[check `));
});
