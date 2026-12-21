import assert from "node:assert/strict";
import { test } from "node:test";
import { Asset, Keypair, Operation } from "@stellar/stellar-sdk";
import { TESTNET } from "../network.js";
import { createClassicProposal } from "../proposals/create.js";
import type { Proposal } from "../proposals/model.js";
import { preflightProposal } from "./proposal-preflight.js";

function classic(): Proposal {
  const key = Keypair.random();
  return createClassicProposal({
    account: key.publicKey(),
    creator: key.publicKey(),
    accountSequence: "100",
    groups: [
      [
        Operation.payment({
          destination: Keypair.random().publicKey(),
          asset: Asset.native(),
          amount: "5",
        }),
      ],
    ],
    networkPassphrase: TESTNET.passphrase,
    network: "testnet",
    now: 1_800_000_000,
  });
}

test("a proposal with nothing left to pay has nothing to check, and a check with no RPC says so", async () => {
  const p = classic();
  const done: Proposal = {
    ...p,
    chunks: p.chunks.map((c) => ({ ...c, state: "executed" as const })),
  };
  assert.equal(await preflightProposal({}, () => ({}) as never, TESTNET, done), undefined);
  await assert.rejects(
    preflightProposal({}, () => ({}) as never, TESTNET, p),
    /No Soroban RPC is configured/,
  );
});
