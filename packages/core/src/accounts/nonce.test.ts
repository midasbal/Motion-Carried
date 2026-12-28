import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, type rpc, StrKey, type xdr } from "@stellar/stellar-sdk";
import { derivedNonce, randomNonce } from "./nested.js";
import { nonceConsumed, nonceLedgerKey } from "./nonce.js";

const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 5));
const OTHER = StrKey.encodeContract(Buffer.alloc(32, 6));
const DELEGATE = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 7));

test("a nonce's ledger key names the account, the nonce and temporary storage, and a number and its text give the same key", () => {
  const key = nonceLedgerKey(ACCOUNT, 12345n);
  assert.equal(key.type, "contractData");
  const data = key.contractData;
  assert.equal(Address.fromScAddress(data.contract).toString(), ACCOUNT);
  assert.equal(data.durability.name, "temporary");
  assert.equal(data.key.type, "scvLedgerKeyNonce");
  assert.equal(data.key.nonceKey.nonce.toString(), "12345");
  assert.equal(key.toXDR("base64"), nonceLedgerKey(ACCOUNT, "12345").toXDR("base64"));
  assert.notEqual(key.toXDR("base64"), nonceLedgerKey(ACCOUNT, 12346n).toXDR("base64"));
  assert.notEqual(key.toXDR("base64"), nonceLedgerKey(OTHER, 12345n).toXDR("base64"));
});

test("a nonce counts as consumed exactly when the node holds its entry, and the question is the key above", async () => {
  const asked: xdr.LedgerKey[] = [];
  const answering = (found: boolean) =>
    ({
      getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
        asked.push(...keys);
        return { entries: found ? [{ key: keys[0] }] : [] };
      },
    }) as unknown as rpc.Server;
  assert.equal(await nonceConsumed(answering(true), ACCOUNT, 9n), true);
  assert.equal(await nonceConsumed(answering(false), ACCOUNT, "9"), false);
  assert.deepEqual(
    asked.map((k) => k.toXDR("base64")),
    [nonceLedgerKey(ACCOUNT, 9n).toXDR("base64"), nonceLedgerKey(ACCOUNT, 9n).toXDR("base64")],
  );
});

test("a delegate's derived nonce is the same every time, fits 63 bits, and changes with the digest and with the delegate", () => {
  const digest = new Uint8Array(32).fill(3);
  const n = derivedNonce(digest, DELEGATE);
  assert.equal(n, derivedNonce(new Uint8Array(32).fill(3), DELEGATE));
  assert.ok(n >= 0n && n < 2n ** 63n);
  const other = new Uint8Array(32).fill(3);
  other[31] = 4;
  assert.notEqual(n, derivedNonce(other, DELEGATE));
  assert.notEqual(n, derivedNonce(digest, StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 8))));
  // A value that a wallet's entry is rebuilt from must not drift between releases.
  assert.equal(n.toString(), "4372270824443891577");
});

test("a random nonce is a positive number of at most 63 bits and two of them differ", () => {
  const seen = new Set<bigint>();
  for (let i = 0; i < 50; i++) {
    const n = randomNonce();
    assert.ok(n >= 0n && n < 2n ** 63n);
    seen.add(n);
  }
  assert.equal(seen.size, 50);
});
