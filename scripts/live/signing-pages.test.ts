import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  type Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import {
  confirmationAnswers,
  exportedTransactions,
  otherTransaction,
  signedExport,
} from "./signing-pages.js";

const treasury = Keypair.random();
const signer = Keypair.random();
const payee = Keypair.random().publicKey();

function payment(): string {
  return new TransactionBuilder(new Account(treasury.publicKey(), "99"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.payment({ destination: payee, asset: Asset.native(), amount: "1" }))
    .setTimeout(300)
    .build()
    .toEnvelope()
    .toXDR("base64");
}

const verifies = (xdr: string, passphrase: string): boolean => {
  const tx = TransactionBuilder.fromXDR(xdr, passphrase) as Transaction;
  const [sig] = tx.signatures;
  return (
    sig !== undefined && signer.verify(tx.hash(), new Uint8Array(sig.signature.value) as never)
  );
};

test("an export is read line by line and only its transactions are signed", () => {
  const xdr = payment();
  const text = `${xdr}\nNetwork passphrase: ${Networks.TESTNET}\n\n`;
  assert.deepEqual(exportedTransactions(text, Networks.TESTNET), [xdr]);
  assert.throws(() => signedExport("nothing here", Networks.TESTNET, signer), /no transaction/);
});

test("a signed export carries the key's signature for this network, or for another on purpose", () => {
  const text = payment();
  assert.equal(verifies(signedExport(text, Networks.TESTNET, signer), Networks.TESTNET), true);
  const foreign = signedExport(text, Networks.TESTNET, signer, Networks.PUBLIC);
  assert.equal(verifies(foreign, Networks.TESTNET), false);
  assert.equal(verifies(foreign, Networks.PUBLIC), true);
});

test("another transaction keeps the account and the sequence number but not the hash", () => {
  const first = TransactionBuilder.fromXDR(payment(), Networks.TESTNET) as Transaction;
  const other = TransactionBuilder.fromXDR(
    otherTransaction(first, Keypair.random().publicKey(), Networks.TESTNET),
    Networks.TESTNET,
  ) as Transaction;
  assert.equal(other.source, first.source);
  assert.equal(other.sequence, first.sequence);
  assert.notEqual(
    Buffer.from(other.hash()).toString("hex"),
    Buffer.from(first.hash()).toString("hex"),
  );
});

test("the typed confirmation is answered from the inputs a page shows", () => {
  const second = Keypair.random().publicKey();
  assert.deepEqual(
    confirmationAnswers(
      ["confirm-id", "confirm-tail-0", "confirm-tail-1", "confirm-yes"],
      "abc123def456",
      [payee, second],
    ),
    [
      { name: "confirm-id", type: "abc123def456" },
      { name: "confirm-tail-0", type: payee.slice(-8) },
      { name: "confirm-tail-1", type: second.slice(-8) },
      { name: "confirm-yes", check: true },
    ],
  );
  assert.throws(() => confirmationAnswers(["confirm-tail-1"], "x", [payee]), /cannot answer/);
});
