import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import { orderAuthorization, withRuleSignature } from "./authorize.js";
import { orderLedgerKey, orderStorageKey } from "./keys.js";
import {
  ASSUMED_FASTEST_LEDGER_SECONDS,
  ledgersToCover,
  MAX_PAYMENTS,
  MIN_PERIOD_SECONDS,
  TTL_MARGIN_LEDGERS,
} from "./lifetime.js";

/**
 * The contract's own tests write contracts/standing-order/vectors.json: its constants, the lifetime
 * rule's answers, the encoding of an order's storage key and the authorization entries its real
 * account accepts for a fixed order. What the product builds must equal them.
 */
interface Vectors {
  constants: {
    assumedFastestLedgerSeconds: number;
    ttlMarginLedgers: number;
    minPeriodSeconds: number;
    maxPayments: number;
  };
  cover: { seconds: number; ledgers: number }[];
  authorizations: {
    memoId: number | null;
    account: string;
    token: string;
    payee: string;
    policy: string;
    amount: string;
    ruleId: number;
    nonce: number;
    expirationLedger: number;
    entry: string;
    storageKey: string;
  }[];
}

const vectors = JSON.parse(
  readFileSync(
    new URL("../../../../contracts/standing-order/vectors.json", import.meta.url),
    "utf8",
  ),
) as Vectors;

/** A payee with a memo id as the muxed address that names it. */
function withMemo(payee: string, id: number): string {
  const raw = StrKey.isValidContract(payee)
    ? StrKey.decodeContract(payee)
    : StrKey.decodeEd25519PublicKey(payee);
  const idBytes = Buffer.alloc(8);
  idBytes.writeBigUInt64BE(BigInt(id));
  const joined = Buffer.concat([raw, idBytes]);
  return StrKey.isValidContract(payee)
    ? StrKey.encodeMuxedContract(joined)
    : StrKey.encodeMed25519PublicKey(joined);
}

test("the constants of the lifetime rule are the contract's", () => {
  assert.equal(ASSUMED_FASTEST_LEDGER_SECONDS, vectors.constants.assumedFastestLedgerSeconds);
  assert.equal(TTL_MARGIN_LEDGERS, vectors.constants.ttlMarginLedgers);
  assert.equal(MIN_PERIOD_SECONDS, vectors.constants.minPeriodSeconds);
  assert.equal(MAX_PAYMENTS, vectors.constants.maxPayments);
});

test("the lifetime function gives the contract's answer for every span it wrote", () => {
  assert.ok(vectors.cover.length >= 8);
  for (const c of vectors.cover) {
    assert.equal(ledgersToCover(BigInt(c.seconds)), BigInt(c.ledgers), `${c.seconds} seconds`);
  }
});

test("an order's storage key and ledger key are encoded as the contract encodes them", () => {
  for (const v of vectors.authorizations) {
    assert.equal(orderStorageKey(v.account, v.ruleId).toXDR("base64"), v.storageKey);
    const key = orderLedgerKey(v.policy, v.account, v.ruleId);
    assert.equal(key.type, "contractData");
    assert.equal(key.contractData.durability.name, "persistent");
    assert.equal(Address.fromScAddress(key.contractData.contract).toString(), v.policy);
    assert.equal(key.contractData.key.toXDR("base64"), v.storageKey);
  }
});

test("the authorization the builder makes is the entry the real account accepted, byte for byte", () => {
  assert.equal(vectors.authorizations.length, 2);
  assert.deepEqual(
    vectors.authorizations.map((v) => v.memoId),
    [null, 77],
  );
  for (const v of vectors.authorizations) {
    const payee = v.memoId === null ? v.payee : withMemo(v.payee, v.memoId);
    const payment = {
      account: v.account,
      token: v.token,
      payee,
      amount: BigInt(v.amount),
      ruleId: v.ruleId,
    };
    const built = orderAuthorization(payment, BigInt(v.nonce), v.expirationLedger);
    assert.equal(
      built.toXDR("base64"),
      v.entry,
      v.memoId === null ? "plain payee" : "payee with a memo id",
    );
    // An entry the network records (no signature yet) becomes the same entry.
    const recorded = xdr.SorobanAuthorizationEntry.fromXDR(v.entry, "base64");
    const credentials = recorded.credentials;
    assert.equal(credentials.type, "sorobanCredentialsAddress");
    const blank = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
        new xdr.SorobanAddressCredentials({
          address: credentials.address.address,
          nonce: credentials.address.nonce,
          signatureExpirationLedger: 1,
          signature: xdr.ScVal.scvVoid(),
        }),
      ),
      rootInvocation: recorded.rootInvocation,
    });
    assert.equal(withRuleSignature(blank, payment, v.expirationLedger).toXDR("base64"), v.entry);
  }
});

test("an entry for another payment or another address is not given the order's signature", () => {
  const v = vectors.authorizations[0] as Vectors["authorizations"][number];
  const payment = {
    account: v.account,
    token: v.token,
    payee: v.payee,
    amount: BigInt(v.amount),
    ruleId: v.ruleId,
  };
  const entry = orderAuthorization(payment, 1n, 5);
  assert.throws(
    () => withRuleSignature(entry, { ...payment, amount: payment.amount + 1n }, 5),
    /not exactly the order's one payment/,
  );
  assert.throws(
    () => withRuleSignature(entry, { ...payment, account: v.token }, 5),
    /other than the treasury/,
  );
});
