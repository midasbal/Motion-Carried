import assert from "node:assert/strict";
import { test } from "node:test";
import {
  classicPaymentOperations,
  createClassicProposal,
  draftOf,
  type Proposal,
  TESTNET,
} from "@motion-carried/core";
import { Keypair, type Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { T0 } from "./test-support/fixtures.js";
import { call, setup, signed } from "./test-support/testkit.js";

const net = "testnet" as const;

test("a cancel proof that is old, or has no time, is refused, and a withdraw proof works once", async () => {
  const { world, pool } = setup();
  const { proposal, draft } = world.smartDraft();
  const [a, b, c] = world.keys as [Keypair, Keypair, Keypair];
  await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  for (const k of [b, c]) {
    await call(pool, "POST", `/v1/proposals/${proposal.id}/approvals`, {
      session: world.smartSession(proposal, k),
    });
  }
  const id = { id: proposal.id, network: net, treasury: proposal.treasury };
  const cancel = `/v1/proposals/${proposal.id}/cancel`;
  const withdraw = `/v1/proposals/${proposal.id}/withdraw`;

  // An old-format request has no time: it is refused with a way forward.
  const old = signed("cancel", id, a);
  const noTime = await call(pool, "POST", cancel, { proof: old.proof });
  assert.equal(noTime.status, 400);
  assert.match(noTime.json.error.message, /update your client/);

  // A proof made long ago is refused even though its signature is good.
  const stale = signed("cancel", id, a, T0 - 100_000);
  const tooOld = await call(pool, "POST", cancel, stale);
  assert.equal(tooOld.status, 401);
  assert.match(tooOld.json.error.message, /too far from the pool's clock/);

  // The time is part of what is signed: claiming another time with the same signature does not verify.
  const forgedTime = await call(pool, "POST", cancel, { proof: old.proof, at: T0 + 1 });
  assert.equal(forgedTime.status, 401);

  // A withdraw proof works once. B approves again after withdrawing; replaying the old proof does not remove it again.
  const bId = world.signerIdOf(b);
  const w = signed("withdraw", id, b);
  const first = await call(pool, "POST", withdraw, { signer: bId, ...w });
  assert.equal(first.status, 200);
  assert.equal(first.json.proposal.approvals.length, 1);
  const again = await call(pool, "POST", `/v1/proposals/${proposal.id}/approvals`, {
    session: world.smartSession(proposal, b),
  });
  assert.equal(again.status, 200);
  assert.equal(again.json.proposal.approvals.length, 2);
  const replay = await call(pool, "POST", withdraw, { signer: bId, ...w });
  assert.equal(replay.status, 401);
  assert.match(replay.json.error.message, /already used/);
  const view = await call(pool, "GET", `/v1/proposals/${proposal.id}`);
  assert.equal(view.json.proposal.approvals.length, 2, "the replay removed nothing");

  // A cancel proof is good once too: the proposal ends, and the same proof cannot be used again.
  const k = signed("cancel", id, c);
  assert.equal((await call(pool, "POST", cancel, k)).status, 200);
  const replayed = await call(pool, "POST", cancel, k);
  assert.notEqual(replayed.status, 200);
});

test("after the first chunk ran, a signer who replaces an offboarded one can approve the chunks still open", async () => {
  const { world, pool } = setup();
  const [a, b, c] = world.keys as [Keypair, Keypair, Keypair];
  const proposal: Proposal = createClassicProposal({
    account: world.classicAccount.publicKey(),
    creator: a.publicKey(),
    accountSequence: "1000",
    groups: [
      classicPaymentOperations([{ to: Keypair.random().publicKey(), amount: "5" }]),
      classicPaymentOperations([{ to: Keypair.random().publicKey(), amount: "6" }]),
    ],
    networkPassphrase: TESTNET.passphrase,
    network: net,
    now: T0,
  });
  const created = await call(pool, "POST", "/v1/proposals", {
    draft: draftOf(proposal),
    proof: world.proof(proposal, a),
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  for (const k of [a, b]) {
    const r = await call(pool, "POST", `/v1/proposals/${proposal.id}/approvals`, {
      session: world.classicSession(proposal, k),
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
  }
  // Chunk 1 runs on the chain, the account moves on, and B is offboarded in favour of C.
  const first = (proposal.chunks[0] as { signable: { txHash: string } }).signable.txHash;
  world.chain.outcomes.set(first, { state: "executed", ledger: 7 });
  const hint = await call(pool, "POST", `/v1/proposals/${proposal.id}/executions`, {
    chunk: 0,
    txHash: first,
  });
  assert.equal(hint.json.view.proposal.chunks[0].state, "executed");
  const account = world.chain.classic.account;
  world.chain.classic = {
    ...world.chain.classic,
    account: {
      ...account,
      sequence: "1001",
      signers: [
        ...account.signers.filter((s) => s.key !== b.publicKey()),
        { key: c.publicKey(), weight: 1, type: "ed25519_public_key" },
      ],
    },
  };
  const full = world.classicSession(proposal, c);
  const open = { signer: full.signer, approvals: [null, full.approvals[1]] };
  const out = await call(pool, "POST", `/v1/proposals/${proposal.id}/approvals`, { session: open });
  assert.equal(out.status, 200, JSON.stringify(out.json));
  const approvers = out.json.proposal.approvals.filter(
    (x: { signer: string }) => x.signer === c.publicKey(),
  );
  assert.deepEqual(
    approvers.map((x: { chunk: number }) => x.chunk),
    [1],
  );
  // A session that leaves out a chunk that has not run is still refused.
  const gap = await call(pool, "POST", `/v1/proposals/${proposal.id}/approvals`, {
    session: { signer: a.publicKey(), approvals: [null, null] },
  });
  assert.notEqual(gap.status, 200);
});

test("the pool refuses a classic proposal whose transaction already carries a signature", async () => {
  const { world, pool } = setup();
  const [a] = world.keys as [Keypair];
  const { proposal, draft } = world.classicDraft();
  const chunk = proposal.chunks[0]?.signable as { txXdr: string; networkPassphrase: string };
  const tx = TransactionBuilder.fromXDR(chunk.txXdr, chunk.networkPassphrase) as Transaction;
  tx.sign(a);
  const forged = { ...draft, chunks: [{ ...chunk, txXdr: tx.toXDR() }] };
  const out = await call(pool, "POST", "/v1/proposals", {
    draft: forged,
    proof: world.proof(proposal, a),
  });
  assert.equal(out.json.error.code, "invalid_proposal");
  assert.match(out.json.error.message, /already carries signatures/);
  // The honest draft is accepted.
  const ok = await call(pool, "POST", "/v1/proposals", { draft, proof: world.proof(proposal, a) });
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
});

test("malformed drafts are answered in the product's own words, never with the platform's error text", async () => {
  const { world, pool } = setup();
  const [a] = world.keys as [Keypair];
  const { proposal, draft } = world.smartDraft();
  const proof = world.proof(proposal, a);
  const broken: Record<string, unknown>[] = [
    { ...draft, chunks: [null] },
    { ...draft, chunks: [{}] },
    { ...draft, chunks: [{ index: 0, signable: 7, state: "pending" }] },
    { ...draft, chunks: [{ index: 0, signable: null }] },
    { ...draft, chunks: [[]] },
  ];
  for (const bad of broken) {
    const out = await call(pool, "POST", "/v1/proposals", { draft: bad, proof });
    assert.ok(out.status >= 400 && out.status < 500, JSON.stringify(out.json));
    const message = String(out.json.error.message);
    assert.doesNotMatch(
      message,
      /Cannot read|undefined|is not a function|is not iterable|reading '|of null|TypeError|XDR/i,
      message,
    );
  }
  const hole = await call(pool, "POST", "/v1/proposals", { draft: broken[0], proof });
  assert.match(hole.json.error.message, /not a well-formed proposal/);
  const noSession = await call(pool, "POST", "/v1/proposals", {
    draft,
    proof: { ...proof, kind: "approval" },
    session: { signer: 3 },
  });
  assert.doesNotMatch(String(noSession.json.error?.message), /Cannot read|undefined|TypeError/i);
});
