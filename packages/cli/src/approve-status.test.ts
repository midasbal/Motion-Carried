import assert from "node:assert/strict";
import { test } from "node:test";
import {
  addApprovalSession,
  applyRevalidation,
  beginChunk,
  createClassicProposal,
  openProposal,
  type Proposal,
  type RevalidationState,
  revalidateProposal,
  settleChunk,
  signClassic,
  nextChunkStanding as standingOf,
  TESTNET,
} from "@motion-carried/core";
import { Asset, Keypair, Operation } from "@stellar/stellar-sdk";

const NOW = 1_800_000_000;

const nextChunkStanding = (p: Proposal, state: RevalidationState | undefined) =>
  standingOf(p, state, "carried execute");

/** Two chunks, signed by `approvals` of two signers (weight 1 each, medium threshold 2). */
async function twoChunks(approvals: number): Promise<{
  p: Proposal;
  state: (sequence: string, medium?: number) => RevalidationState;
}> {
  const treasury = Keypair.random();
  const signers = [Keypair.random(), Keypair.random()];
  const pay = (): ReturnType<typeof Operation.payment> =>
    Operation.payment({
      destination: Keypair.random().publicKey(),
      asset: Asset.native(),
      amount: "3",
    });
  let p = openProposal(
    createClassicProposal({
      account: treasury.publicKey(),
      creator: (signers[0] as Keypair).publicKey(),
      accountSequence: "100",
      groups: [[pay()], [pay()]],
      networkPassphrase: TESTNET.passphrase,
      network: "testnet",
      now: NOW,
    }),
    NOW,
  );
  for (const k of signers.slice(0, approvals)) {
    p = await addApprovalSession(
      p,
      {
        signer: k.publicKey(),
        approvals: p.chunks.map((c) => ({
          scheme: "classic" as const,
          signature: signClassic(c.signable as never, k),
        })),
      },
      { now: NOW },
    );
  }
  const state = (sequence: string, medium = 2): RevalidationState =>
    ({
      now: NOW,
      account: {
        id: treasury.publicKey(),
        sequence,
        signers: signers.map((k) => ({
          key: k.publicKey(),
          weight: 1,
          type: "ed25519_public_key",
        })),
        thresholds: { low: 1, medium, high: medium },
      },
    }) as never;
  return { p, state };
}

const hashOf = (p: Proposal, i: number): string =>
  (p.chunks[i] as { signable: { txHash: string } }).signable.txHash;

/** The proposal as a pool holds it once its approvals are in and the chain was read. */
function ready(p: Proposal, state: RevalidationState): Proposal {
  return applyRevalidation(p, revalidateProposal(p, state), NOW);
}

/** Chunk 0 has run: the proposal records it. */
function afterFirst(p: Proposal, state: RevalidationState): Proposal {
  const hash = hashOf(p, 0);
  const sent = beginChunk(ready(p, state), 0, { txHash: hash, at: NOW, validUntil: NOW + 100_000 });
  return settleChunk(sent, 0, { ok: true, txHash: hash, ledger: 9 }, NOW);
}

test("after a chunk ran, the next one that can run now is reported as ready", async () => {
  const { p, state } = await twoChunks(2);
  const ran = afterFirst(p, state("100"));
  assert.deepEqual(nextChunkStanding(ran, state("101")), { nextChunkReady: true, next: 2 });
  // The same view as inspect: revalidation says the proposal is ready.
  assert.equal(
    revalidateProposal(
      applyRevalidation(ran, revalidateProposal(ran, state("101")), NOW),
      state("101"),
    ).chunks[1]?.ready,
    true,
  );
});

test("a next chunk without enough approvals, or waiting for the chain, says why", async () => {
  // The threshold was raised after the first chunk ran: two approvals no longer reach it.
  const one = await twoChunks(2);
  const notEnough = nextChunkStanding(afterFirst(one.p, one.state("100")), one.state("101", 3));
  assert.equal(notEnough.nextChunkReady, false);
  assert.equal(notEnough.next, 2);
  assert.match(notEnough.why ?? "", /approvals|weight|threshold/i);

  const two = await twoChunks(2);
  const unread = nextChunkStanding(afterFirst(two.p, two.state("100")), undefined);
  assert.equal(unread.nextChunkReady, false);
  assert.match(unread.why ?? "", /could not be read/);

  const sent = beginChunk(ready(two.p, two.state("100")), 0, {
    txHash: hashOf(two.p, 0),
    at: NOW,
    validUntil: NOW + 100_000,
  });
  const pending = nextChunkStanding(sent, two.state("100"));
  assert.equal(pending.nextChunkReady, false);
  assert.equal(pending.next, 1);
  assert.match(pending.why ?? "", /was sent and is not settled/);
});

test("every chunk run reports no next chunk", async () => {
  const { p, state } = await twoChunks(2);
  const first = afterFirst(p, state("100"));
  const hash = hashOf(first, 1);
  const second = settleChunk(
    beginChunk(first, 1, { txHash: hash, at: NOW, validUntil: NOW + 100_000 }),
    1,
    { ok: true, txHash: hash, ledger: 10 },
    NOW,
  );
  assert.deepEqual(nextChunkStanding(second, state("102")), {
    nextChunkReady: false,
    next: null,
    why: "every chunk has already run",
  });
});
