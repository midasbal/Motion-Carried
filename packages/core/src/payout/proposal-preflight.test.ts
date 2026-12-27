import assert from "node:assert/strict";
import { test } from "node:test";
import { Asset, Keypair, Operation, StrKey } from "@stellar/stellar-sdk";
import type { RuleView } from "../accounts/rules.js";
import { TESTNET } from "../network.js";
import { createClassicProposal } from "../proposals/create.js";
import type { Proposal } from "../proposals/model.js";
import { ruleTokenRefusal } from "./prepare.js";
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

test("a rule scoped on another contract than the chosen token is refused in one sentence, and a rule for the token or for any contract is not", () => {
  const token = StrKey.encodeContract(Buffer.alloc(32, 2));
  const other = StrKey.encodeContract(Buffer.alloc(32, 3));
  const rule = (scope: RuleView["scope"]) => ({ id: 4, name: "payout WALK", scope });
  const refused = ruleTokenRefusal(rule({ kind: "call", contract: other }), token);
  assert.match(refused ?? "", /^Rule 4 \("payout WALK"\) approves only payouts of the token C/);
  assert.match(refused ?? "", /Nothing was checked or sent\.$/);
  assert.equal(
    refused?.split(". ").length,
    2,
    "one sentence of reason and the note that nothing was sent",
  );
  assert.equal(ruleTokenRefusal(rule({ kind: "call", contract: token }), token), undefined);
  assert.equal(ruleTokenRefusal(rule({ kind: "default" }), token), undefined);
  assert.equal(ruleTokenRefusal(undefined, token), undefined);
});
