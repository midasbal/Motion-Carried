import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { SEP7_MESSAGE_MAX, sep7Refusal, sep7SignUri } from "./sep7.js";

test("a signing link carries the transaction, the network and a message, and no callback", () => {
  const xdr = "AAAA+/8=";
  const uri = sep7SignUri({
    xdr,
    networkPassphrase: Networks.TESTNET,
    message: "x".repeat(400),
    publicKey: "GABC",
  });
  assert.match(uri, /^web\+stellar:tx\?xdr=AAAA%2B%2F8%3D&network_passphrase=/);
  const query = new URLSearchParams(uri.slice(uri.indexOf("?") + 1));
  assert.deepEqual([...query.keys()], ["xdr", "network_passphrase", "msg", "pubkey"]);
  assert.equal(query.get("xdr"), xdr);
  assert.equal(query.get("network_passphrase"), Networks.TESTNET);
  assert.equal(query.get("msg")?.length, SEP7_MESSAGE_MAX);
});

test("no link is made where one signature would be enough to send the transaction", () => {
  const [a, b, c] = [0, 1, 2].map(() => Keypair.random().publicKey()) as [string, string, string];
  const key = (k: string, weight: number, type = "ed25519_public_key") => ({
    key: k,
    weight,
    type,
  });
  const two = [key(a, 1), key(b, 1), key(c, 3)];
  assert.match(sep7Refusal(2, two) ?? "", /one signature is enough/);
  assert.equal(sep7Refusal(2, two, a), undefined);
  assert.match(sep7Refusal(2, two, c) ?? "", /weight 3/);
  assert.equal(sep7Refusal(2, [key(a, 1), key(b, 1)]), undefined);
  assert.match(sep7Refusal(0, [key(a, 1)]) ?? "", /one signature is enough/);
  // A pre-authorized or hash signer cannot be the key a wallet signs with.
  assert.equal(sep7Refusal(2, [key(a, 1), key("ab", 5, "sha256_hash")]), undefined);
  assert.match(sep7Refusal(2, two, Keypair.random().publicKey()) ?? "", /is not a key/);
  assert.match(sep7Refusal(null, two) ?? "", /is not known/);
});
