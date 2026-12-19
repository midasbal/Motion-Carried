import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { classicDelegateShortfall, signDelegatedAsClassic } from "../accounts/approvals.js";
import type { RuleView } from "../accounts/rules.js";
import { delegatedSigner, signerId } from "../accounts/signers.js";
import type { ClassicAccountInfo } from "../classic/threshold.js";
import { proposalFromFixture } from "../fixtures.js";
import { TESTNET_CONTRACTS as C } from "../testnet-contracts.js";
import { applyRevalidation, openProposal } from "./lifecycle.js";
import { addApprovalSession, delegatedExpiry, newProposal } from "./model.js";
import { revalidateProposal, type SmartState } from "./revalidate.js";

const NOW = 1_800_000_000;

const info = (
  id: string,
  keys: readonly Keypair[],
  medium: number,
  weights = keys.map(() => 1),
): ClassicAccountInfo => ({
  id,
  signers: keys.map((k, i) => ({
    key: k.publicKey(),
    weight: weights[i] ?? 1,
    type: "ed25519_public_key",
  })),
  thresholds: { low: 1, medium, high: medium },
});

test("a classic delegate's threshold is rechecked at revalidation: raised, or a key removed, and its approval stops counting", async () => {
  const { proposal } = proposalFromFixture("smart-delegated.json");
  const classic = Keypair.random().publicKey();
  const keys = [Keypair.random(), Keypair.random(), Keypair.random()];
  const approval = await signDelegatedAsClassic(proposal, classic, [
    keys[0] as Keypair,
    keys[1] as Keypair,
  ]);
  const ref = delegatedSigner(classic);
  assert.equal(classicDelegateShortfall(approval, info(classic, keys, 2)), undefined);
  assert.match(
    classicDelegateShortfall(approval, info(classic, keys, 3)) ?? "",
    /weight of 2, below the medium threshold of 3/,
  );
  assert.match(
    classicDelegateShortfall(
      approval,
      info(classic, [keys[0] as Keypair, keys[2] as Keypair], 1),
    ) ?? "",
    /no longer a signer/,
  );

  const rule: RuleView = {
    id: proposal.ruleIds[0] ?? 0,
    name: "multisig",
    scope: { kind: "default" },
    validUntil: null,
    signers: [ref],
    signerIds: [0],
    policies: [{ address: C.thresholdPolicy, kind: "threshold", threshold: 1 }],
  };
  const state = (accounts?: Record<string, ClassicAccountInfo>): SmartState => ({
    ledger: proposal.expiryLedger - 1000,
    wasmHash: proposal.wasmHash,
    rules: [rule],
    ...(accounts ? { delegateAccounts: accounts } : {}),
  });
  let p = openProposal(
    newProposal({
      kind: "smart",
      network: "testnet",
      creator: classic,
      createdAt: NOW,
      chunks: [proposal],
    }),
    NOW,
  );
  p = await addApprovalSession(
    p,
    { signer: signerId(ref), approvals: [{ scheme: "smart", approval }] },
    { now: NOW },
  );
  const fine = revalidateProposal(p, state({ [classic]: info(classic, keys, 2) }));
  assert.equal(fine.ready, true);
  const raised = revalidateProposal(p, state({ [classic]: info(classic, keys, 3) }));
  assert.equal(raised.ready, false);
  assert.equal(raised.chunks[0]?.approvals[0]?.code, "delegate-below-threshold");
  assert.match(raised.chunks[0]?.approvals[0]?.message ?? "", /has to approve again/);
  assert.equal(applyRevalidation(p, raised, NOW).status, "collecting");
  const unknown = revalidateProposal(p, state());
  assert.equal(unknown.ready, true, "without a reading of the account it is not rechecked");
});

test("L8: a delegate whose signed entry has lapsed can approve again without withdrawing first", async () => {
  const { proposal } = proposalFromFixture("smart-delegated.json");
  const classic = Keypair.random().publicKey();
  const keys = [Keypair.random(), Keypair.random()];
  const approval = await signDelegatedAsClassic(proposal, classic, keys);
  const ref = delegatedSigner(classic);
  const end = delegatedExpiry(approval);
  assert.ok(end !== undefined, "a delegate's approval ends at a ledger");
  const session = { signer: signerId(ref), approvals: [{ scheme: "smart" as const, approval }] };
  let p = openProposal(
    newProposal({
      kind: "smart",
      network: "testnet",
      creator: classic,
      createdAt: NOW,
      chunks: [proposal],
    }),
    NOW,
  );
  p = await addApprovalSession(p, session, { now: NOW });
  await assert.rejects(
    addApprovalSession(p, session, { now: NOW, ledger: end - 1 }),
    /already approved/,
  );
  await assert.rejects(addApprovalSession(p, session, { now: NOW }), /already approved/);
  const again = await addApprovalSession(p, session, { now: NOW + 5, ledger: end });
  assert.equal(again.approvals.length, 1, "the lapsed record was replaced, not added to");
  assert.equal(again.approvals[0]?.createdAt, NOW + 5);
});
