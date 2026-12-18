import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Asset,
  Keypair,
  Operation,
  type Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { classicSignatureVector } from "../accounts/nested.js";
import { loadFixture } from "../fixtures.js";
import { TESTNET } from "../network.js";
import { createClassicPayout, createClassicRevocation } from "../proposals/create.js";
import {
  buildClassicProposal,
  type ClassicProposal,
  type ClassicSignature,
  DEFAULT_CLASSIC_LIFETIME_SECONDS,
  feeBump,
  mergeClassicSignatures,
  parseClassicProposal,
  signClassic,
  sufficientSignatures,
  verifyClassicSignature,
} from "./proposal.js";
import {
  type ClassicAccountInfo,
  checkClassicThreshold,
  operationCategory,
  transactionCategory,
} from "./threshold.js";

interface Fx {
  passphrase: string;
  proposals: { xdr: string; seq: string }[];
  signatures: Record<string, { publicKey: string; signature: string }>;
  signerKeys: string[];
}

function recorded(index: number): ClassicProposal {
  const fx = loadFixture<Fx>("classic.json");
  const p = fx.proposals[index];
  assert.ok(p);
  const tx = TransactionBuilder.fromXDR(p.xdr, fx.passphrase) as Transaction;
  return {
    version: 1,
    account: tx.source,
    networkPassphrase: fx.passphrase,
    txXdr: p.xdr,
    txHash: Buffer.from(tx.hash()).toString("hex"),
    sequence: tx.sequence,
    minTime: Number(tx.timeBounds?.minTime ?? 0),
    maxTime: Number(tx.timeBounds?.maxTime ?? 0),
  };
}

const sigOf = (name: string): ClassicSignature => {
  const s = loadFixture<Fx>("classic.json").signatures[name];
  assert.ok(s);
  return { publicKey: s.publicKey, signature: Buffer.from(s.signature, "base64").toString("hex") };
};

const account = (p: ClassicProposal): ClassicAccountInfo => ({
  id: p.account,
  signers: loadFixture<Fx>("classic.json").signerKeys.map((key) => ({
    key,
    weight: 1,
    type: "ed25519_public_key",
  })),
  thresholds: { low: 2, medium: 2, high: 2 },
});

const verifyKey = (p: ClassicProposal) => (key: string, sig: Uint8Array) =>
  verifyClassicSignature(p, { publicKey: key, signature: Buffer.from(sig).toString("hex") });

test("recorded signatures verify against the transaction hash of the recorded proposal", () => {
  const p = recorded(0);
  for (const n of ["classic-1-CS1", "classic-1-CS3"])
    assert.equal(verifyClassicSignature(p, sigOf(n)), true);
  // The same signature is worthless on the competing proposal: it signs a different hash.
  assert.equal(verifyClassicSignature(recorded(1), sigOf("classic-1-CS1")), false);
});

test("two competing proposals share one sequence number", () => {
  assert.equal(recorded(0).sequence, recorded(1).sequence);
  assert.notEqual(recorded(0).txHash, recorded(1).txHash);
});

test("merging checks every signature and counts weights against the threshold", () => {
  const p = recorded(0);
  const info = account(p);
  const one = mergeClassicSignatures(p, [sigOf("classic-1-CS1")]);
  const r1 = checkClassicThreshold(one, info, verifyKey(p));
  assert.equal(r1.collected, 1);
  assert.equal(r1.required, 2);
  assert.equal(r1.met, false);
  assert.equal(r1.missing.length, 2);
  const two = mergeClassicSignatures(p, [
    sigOf("classic-1-CS1"),
    sigOf("classic-1-CS3"),
    sigOf("classic-1-CS3"),
  ]);
  assert.equal(two.signatures.length, 2);
  assert.equal(checkClassicThreshold(two, info, verifyKey(p)).met, true);
  assert.throws(
    () => mergeClassicSignatures(recorded(1), [sigOf("classic-1-CS1")]),
    /does not verify/,
  );
});

test("a signature from a key that is not a signer is reported as unknown", () => {
  const p = recorded(0);
  const stranger = Keypair.random();
  const tx = mergeClassicSignatures(p, [sigOf("classic-1-CS1")]);
  const s = signClassic(p, stranger);
  tx.addSignature(s.publicKey, Buffer.from(s.signature, "hex").toString("base64"));
  const r = checkClassicThreshold(tx, account(p), verifyKey(p));
  assert.equal(r.unknown.length, 1);
  assert.equal(r.collected, 1);
});

test("a proposal is built with time bounds and an explicit sequence", () => {
  const kp = Keypair.random();
  const dest = Keypair.random().publicKey();
  const p = buildClassicProposal({
    account: kp.publicKey(),
    accountSequence: "100",
    operations: [Operation.payment({ destination: dest, asset: Asset.native(), amount: "5" })],
    networkPassphrase: "Test SDF Network ; September 2015",
    minTime: 1000,
    maxTime: 2000,
  });
  assert.equal(p.sequence, "101");
  const tx = parseClassicProposal(p);
  assert.equal(tx.timeBounds?.maxTime, "2000");
  assert.throws(
    () =>
      buildClassicProposal({
        account: kp.publicKey(),
        accountSequence: "1",
        operations: [],
        networkPassphrase: p.networkPassphrase,
      }),
    /at least one/,
  );
  assert.throws(() => parseClassicProposal({ ...p, txHash: "00".repeat(32) }), /hash/);
});

test("thresholds follow the operation kinds", () => {
  const kp = Keypair.random();
  const base = {
    account: kp.publicKey(),
    accountSequence: "1",
    networkPassphrase: "Test SDF Network ; September 2015",
    minTime: 1,
    maxTime: 9,
  };
  const pay = Operation.payment({
    destination: Keypair.random().publicKey(),
    asset: Asset.native(),
    amount: "1",
  });
  const opts = Operation.setOptions({
    signer: { ed25519PublicKey: Keypair.random().publicKey(), weight: 1 },
  });
  const home = Operation.setOptions({ homeDomain: "example.org" });
  const bump = Operation.bumpSequence({ bumpTo: "500" });
  assert.equal(
    transactionCategory(parseClassicProposal(buildClassicProposal({ ...base, operations: [pay] }))),
    "medium",
  );
  assert.equal(
    transactionCategory(
      parseClassicProposal(buildClassicProposal({ ...base, operations: [pay, opts] })),
    ),
    "high",
  );
  assert.equal(
    transactionCategory(
      parseClassicProposal(buildClassicProposal({ ...base, operations: [home] })),
    ),
    "medium",
  );
  assert.equal(
    transactionCategory(
      parseClassicProposal(buildClassicProposal({ ...base, operations: [bump] })),
    ),
    "low",
  );
  assert.equal(
    operationCategory(Operation.accountMerge({ destination: kp.publicKey() }) as never),
    "high",
  );
});

test("a fee bump wraps a signed transaction and is signed only by the payer", () => {
  const p = recorded(0);
  const inner = mergeClassicSignatures(p, [sigOf("classic-1-CS1"), sigOf("classic-1-CS3")]);
  const payer = Keypair.random();
  const bump = feeBump(inner, payer, "1000", p.networkPassphrase);
  assert.equal(bump.signatures.length, 1);
  assert.equal(bump.innerTransaction.signatures.length, 2);
  assert.equal(bump.feeSource, payer.publicKey());
});

test("the delegate signature vector is sorted by public key bytes", () => {
  const keys = [Keypair.random(), Keypair.random(), Keypair.random()];
  const v = classicSignatureVector(
    keys.map((k) => ({ publicKey: k.rawPublicKey(), signature: new Uint8Array(64) })),
  );
  assert.equal(v.type, "scvVec");
  const items = v.type === "scvVec" ? (v.vec ?? []) : [];
  const order = items.map((m) => {
    if (m.type !== "scvMap" || !m.map) throw new Error("expected a map");
    const pk = m.map.find(
      (kv) =>
        kv.key.type === "scvSymbol" && Buffer.from(kv.key.sym.bytes).toString() === "public_key",
    );
    if (pk?.val.type !== "scvBytes") throw new Error("expected bytes");
    return Buffer.from(pk.val.bytes.value).toString("hex");
  });
  const want = keys.map((k) => Buffer.from(k.rawPublicKey()).toString("hex")).sort();
  assert.deepEqual(order, want);
});

test("the stated sequence, time bounds and network must be the ones in the transaction", () => {
  const acct = Keypair.random().publicKey();
  const good = buildClassicProposal({
    account: acct,
    accountSequence: "100",
    operations: [Operation.bumpSequence({ bumpTo: "0" })],
    networkPassphrase: TESTNET.passphrase,
    minTime: 0,
    maxTime: 2_000_000_000,
  });
  assert.doesNotThrow(() => parseClassicProposal(good, TESTNET.passphrase));
  assert.throws(
    () => parseClassicProposal({ ...good, maxTime: good.maxTime + 3600 }),
    /expiry time is not the one/,
  );
  assert.throws(() => parseClassicProposal({ ...good, minTime: 5 }), /start time is not the one/);
  assert.throws(
    () => parseClassicProposal({ ...good, sequence: "999" }),
    /sequence number is not the one/,
  );
  // Built consistently for another network, so its hash is self-consistent but it is not for this one.
  const foreign = buildClassicProposal({
    account: acct,
    accountSequence: "100",
    operations: [Operation.bumpSequence({ bumpTo: "0" })],
    networkPassphrase: "Some Other Network ; 2026",
    maxTime: 2_000_000_000,
  });
  assert.doesNotThrow(() => parseClassicProposal(foreign));
  assert.throws(() => parseClassicProposal(foreign, TESTNET.passphrase), /another network/);
});

test("a classic proposal lasts 72 hours unless told otherwise, and a revocation consumes the sequence number", () => {
  assert.equal(DEFAULT_CLASSIC_LIFETIME_SECONDS, 72 * 3600);
  const acct = Keypair.random().publicKey();
  const creator = Keypair.random().publicKey();
  const base = {
    account: acct,
    creator,
    accountSequence: "100",
    networkPassphrase: TESTNET.passphrase,
    network: "testnet" as const,
    now: 1_800_000_000,
  };
  const pay = createClassicPayout({ ...base, lines: [{ to: creator, amount: "5" }] });
  assert.equal(
    (pay.chunks[0] as { signable: ClassicProposal }).signable.maxTime,
    base.now + 72 * 3600,
  );
  assert.equal(pay.expiry.value, base.now + 72 * 3600);
  const target = (pay.chunks[0] as { signable: ClassicProposal }).signable.sequence;
  const revoke = createClassicRevocation({
    account: acct,
    creator,
    sequenceToConsume: target,
    networkPassphrase: TESTNET.passphrase,
    network: "testnet",
    now: base.now,
  });
  const r = revoke.chunks[0]?.signable as ClassicProposal;
  assert.equal(r.sequence, target, "same sequence number as what it revokes");
  const tx = parseClassicProposal(r, TESTNET.passphrase);
  assert.equal(tx.operations[0]?.type, "bumpSequence");
  assert.equal(transactionCategory(tx), "low");
  assert.throws(
    () => createClassicRevocation({ ...base, sequenceToConsume: "0", account: acct }),
    /no sequence number/,
  );
});

test("only as many signatures as the threshold needs go on the envelope, because the network refuses extras", () => {
  const sig = (k: string) => ({ publicKey: k, signature: "00" });
  const weights: Record<string, number> = { A: 1, B: 1, C: 2 };
  const w = (k: string) => weights[k] ?? 0;
  assert.deepEqual(
    sufficientSignatures([sig("A"), sig("B"), sig("C")], w, 2).map((s) => s.publicKey),
    ["C"],
  );
  assert.deepEqual(
    sufficientSignatures([sig("A"), sig("B")], w, 2).map((s) => s.publicKey),
    ["A", "B"],
  );
  assert.deepEqual(
    sufficientSignatures([sig("A"), sig("B"), sig("Z")], w, 1).map((s) => s.publicKey),
    ["A"],
  );
  assert.deepEqual(
    sufficientSignatures([sig("A")], w, 2).map((s) => s.publicKey),
    ["A"],
    "short of the weight, it takes what it has",
  );
});
