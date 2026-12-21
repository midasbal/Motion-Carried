import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Account,
  FeeBumpTransaction,
  Keypair,
  Operation,
  Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { TESTNET } from "./network.js";
import { ExecutionRefused } from "./refused.js";
import { acceptSigned, asTxSigner, keypairSigner, signWith } from "./signer.js";

const PASS = TESTNET.passphrase;

const unsigned = (source: Keypair, fee = "100"): Transaction =>
  new TransactionBuilder(new Account(source.publicKey(), "5"), { fee, networkPassphrase: PASS })
    .addOperation(Operation.bumpSequence({ bumpTo: "9" }))
    .setTimeout(60)
    .build();

const signedBy = (tx: Transaction, key: Keypair): string => {
  const copy = TransactionBuilder.fromXDR(tx.toXDR(), PASS) as Transaction;
  copy.sign(key);
  return copy.toXDR();
};

const refusal = (e: unknown): boolean => e instanceof ExecutionRefused;

test("a key is a signer, and a key given where a signer is expected is wrapped", async () => {
  const key = Keypair.random();
  const tx = unsigned(key);
  const signer = keypairSigner(key);
  assert.equal(signer.publicKey, key.publicKey());
  const signed = await signWith(signer, tx, PASS);
  assert.ok(signed instanceof Transaction);
  assert.equal(signed.signatures.length, 1);
  assert.equal(tx.signatures.length, 0, "the transaction that was asked about is not changed");
  assert.equal(asTxSigner(key).publicKey, key.publicKey());
  assert.equal(asTxSigner(signer), signer);
});

test("a signed envelope is accepted only when it is the exported transaction signed by the expected key", () => {
  const key = Keypair.random();
  const tx = unsigned(key);
  const good = signedBy(tx, key);
  assert.ok(acceptSigned(tx, ` ${good}\n`, key.publicKey(), PASS) instanceof Transaction);
  // not a transaction at all
  assert.throws(() => acceptSigned(tx, "hello", key.publicKey(), PASS), refusal);
  // not signed
  assert.throws(() => acceptSigned(tx, tx.toXDR(), key.publicKey(), PASS), /no valid signature/);
  // signed by someone else
  assert.throws(
    () => acceptSigned(tx, signedBy(tx, Keypair.random()), key.publicKey(), PASS),
    /no valid signature/,
  );
  // a different transaction (the fee was edited) signed by the right key
  assert.throws(
    () => acceptSigned(tx, signedBy(unsigned(key, "200"), key), key.publicKey(), PASS),
    /not the transaction that was exported/,
  );
});

test("a fee-bump is checked the same way, and a plain transaction does not pass for one", () => {
  const payer = Keypair.random();
  const inner = unsigned(Keypair.random());
  const bump = TransactionBuilder.buildFeeBumpTransaction(payer.publicKey(), "300", inner, PASS);
  const signed = TransactionBuilder.fromXDR(bump.toXDR(), PASS) as FeeBumpTransaction;
  signed.sign(payer);
  assert.ok(
    acceptSigned(bump, signed.toXDR(), payer.publicKey(), PASS) instanceof FeeBumpTransaction,
  );
  assert.throws(() => acceptSigned(bump, inner.toXDR(), payer.publicKey(), PASS), /fee-bump/);
  assert.throws(
    () => acceptSigned(bump, bump.toXDR(), payer.publicKey(), PASS),
    /no valid signature/,
  );
});

test("a signer that gives back another transaction is caught before anything is sent", async () => {
  const key = Keypair.random();
  const liar = {
    publicKey: key.publicKey(),
    sign: async () => signedBy(unsigned(key, "999"), key),
  };
  await assert.rejects(signWith(liar, unsigned(key), PASS), refusal);
});
