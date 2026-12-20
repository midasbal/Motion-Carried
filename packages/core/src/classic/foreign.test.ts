import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { toHex } from "../bytes.js";
import { TESTNET } from "../network.js";
import { createClassicProposal } from "../proposals/create.js";
import { newProposal, verifyProposal } from "../proposals/model.js";
import { describeClassic } from "./decode.js";
import { adoptClassicXdr, IntakeRefused } from "./intake.js";
import { buildClassicProposal, type ClassicProposal, parseClassicProposal } from "./proposal.js";

const treasury = Keypair.random().publicKey();
const victim = Keypair.random().publicKey();
const payee = Keypair.random().publicKey();
const NOW = 1_800_000_000;

const pay = (amount: string, source?: string) =>
  Operation.payment({
    destination: payee,
    asset: Asset.native(),
    amount,
    ...(source ? { source } : {}),
  });

/** A transaction as another client could post it: built by hand, so no check of ours has run. */
function posted(ops: xdr.Operation[], fee = "100", maxTime = NOW + 3600): ClassicProposal {
  const b = new TransactionBuilder(new Account(treasury, "9"), {
    fee,
    networkPassphrase: Networks.TESTNET,
    timebounds: { minTime: 0, maxTime },
  });
  for (const op of ops) b.addOperation(op);
  const tx = b.build();
  return {
    version: 1,
    account: treasury,
    networkPassphrase: Networks.TESTNET,
    txXdr: tx.toXDR(),
    txHash: toHex(tx.hash()),
    sequence: tx.sequence,
    minTime: 0,
    maxTime,
  };
}

const FOREIGN = /Operation 2 \(payment\) is made on behalf of G.*not the treasury/;

test("a payout whose second operation acts for another account is refused when it is built, read, made, posted and adopted", () => {
  const ops = [pay("1"), pay("500", victim)];
  assert.throws(
    () =>
      buildClassicProposal({
        account: treasury,
        accountSequence: "9",
        operations: ops,
        networkPassphrase: TESTNET.passphrase,
      }),
    FOREIGN,
  );
  const hand = posted(ops);
  assert.throws(() => parseClassicProposal(hand), FOREIGN);
  assert.throws(() => describeClassic(hand), FOREIGN, "a signer inspecting it is refused too");
  assert.throws(
    () =>
      newProposal({
        kind: "classic",
        network: "testnet",
        creator: victim,
        createdAt: NOW,
        chunks: [hand],
      }),
    FOREIGN,
  );
  assert.throws(
    () =>
      createClassicProposal({
        account: treasury,
        creator: victim,
        accountSequence: "9",
        groups: [ops],
        networkPassphrase: TESTNET.passphrase,
        network: "testnet",
        now: NOW,
      }),
    FOREIGN,
  );
  const info = {
    id: treasury,
    sequence: "8",
    signers: [{ key: victim, weight: 1, type: "ed25519_public_key" }],
    thresholds: { low: 1, medium: 1, high: 1 },
  };
  const unsigned = new TransactionBuilder(new Account(treasury, "8"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
    timebounds: { minTime: 0, maxTime: NOW + 3600 },
  });
  for (const op of ops) unsigned.addOperation(op);
  assert.throws(
    () => adoptClassicXdr(unsigned.build().toXDR(), info, Networks.TESTNET, NOW),
    (e: Error) => e instanceof IntakeRefused && FOREIGN.test(e.message),
  );
});

test("a stored proposal that holds a foreign operation does not verify", () => {
  const good = createClassicProposal({
    account: treasury,
    creator: victim,
    accountSequence: "9",
    groups: [[pay("1")]],
    networkPassphrase: TESTNET.passphrase,
    network: "testnet",
    now: NOW,
  });
  assert.doesNotThrow(() => verifyProposal(good));
  const swapped = {
    ...good,
    chunks: [{ ...good.chunks[0], signable: posted([pay("1"), pay("2", victim)]) }],
  };
  assert.throws(() => verifyProposal(swapped as never), /on behalf of/);
});

test("an operation that names the treasury as its own source is the treasury's operation and is fine", () => {
  const own = posted([pay("1", treasury), pay("2")]);
  assert.doesNotThrow(() => parseClassicProposal(own));
  assert.match(describeClassic(own).lines[0]?.text ?? "", /^Batch payout: 2 payments/);
});

test("a proposal in the old V0 envelope format is refused where it is read, not later in the decode", () => {
  const hand = posted([pay("1")]);
  const tx = TransactionBuilder.fromXDR(hand.txXdr, Networks.TESTNET);
  const v1 = (tx.toEnvelope() as xdr.TransactionEnvelope & { value: xdr.TransactionV1Envelope })
    .value.tx;
  const v0 = new xdr.TransactionV0({
    sourceAccountEd25519: StrKey.decodeEd25519PublicKey(treasury),
    fee: v1.fee,
    seqNum: v1.seqNum,
    timeBounds: v1.cond.value as xdr.TimeBounds,
    memo: v1.memo,
    operations: v1.operations,
    ext: xdr.TransactionV0Ext.v0(),
  });
  const old = xdr.TransactionEnvelope.envelopeTypeTxV0(
    new xdr.TransactionV0Envelope({ tx: v0, signatures: [] }),
  ).toXDR("base64");
  assert.equal(
    toHex(TransactionBuilder.fromXDR(old, Networks.TESTNET).hash()),
    hand.txHash,
    "the same transaction hash, so only the envelope check can tell",
  );
  assert.throws(() => parseClassicProposal({ ...hand, txXdr: old }), /old V0 envelope/);
});

test("the fee and the lifetime a proposal may carry are capped where it is read, not only where it is made", () => {
  assert.doesNotThrow(() => parseClassicProposal(posted([pay("1")], "1000000")));
  assert.throws(() => parseClassicProposal(posted([pay("1")], "1000001")), /more than the 1000000/);
  const long = (maxTime: number) =>
    newProposal({
      kind: "classic",
      network: "testnet",
      creator: victim,
      createdAt: NOW,
      chunks: [posted([pay("1")], "100", maxTime)],
    });
  assert.doesNotThrow(() => long(NOW + 30 * 86400));
  assert.throws(() => long(NOW + 30 * 86400 + 1), /at most 30 days/);
  const made = long(NOW + 86400);
  assert.throws(
    () => verifyProposal({ ...made, createdAt: NOW - 40 * 86400 } as never),
    /at most 30 days|does not match/,
  );
});
