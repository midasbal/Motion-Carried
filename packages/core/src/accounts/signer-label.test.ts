import assert from "node:assert/strict";
import { test } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import { toHex } from "../bytes.js";
import { TESTNET_CONTRACTS as C } from "../testnet-contracts.js";
import { signerName } from "./approver.js";
import { passkeyFingerprint, passkeyLongCheck } from "./passkey-signer.js";
import {
  messageSignerLabel,
  passkeyCheckLines,
  signerLabel,
  signerLabelChecked,
  storedSignerLabel,
  withStoredCheck,
} from "./signer-label.js";
import { delegatedSigner, ed25519Signer, externalSigner, signerId } from "./signers.js";

const raw = new Uint8Array(32).fill(7);
const G = StrKey.encodeEd25519PublicKey(raw);
const passkeyData = new Uint8Array([4, ...new Uint8Array(64).fill(3), 1, 2, 3, 4]);

test("a signer has one label: its name when someone gave it one, with the stable form, else the stable form alone", () => {
  const key = ed25519Signer(C.ed25519Verifier, raw);
  const passkey = externalSigner(C.webauthnVerifier, passkeyData);
  const plainKey = signerLabel(key);
  assert.match(plainKey, new RegExp(G));
  assert.equal(
    signerLabel(key, { byAddress: (a) => (a === G ? "alice" : undefined) }),
    `alice (${plainKey})`,
  );
  assert.equal(
    signerLabel(key, { byId: new Map([[signerId(key), "alice"]]) }),
    `alice (${plainKey})`,
  );
  const fp = passkeyFingerprint(passkeyData);
  assert.equal(signerLabel(passkey), `passkey ${fp}`);
  assert.equal(
    signerLabel(passkey, { byKeyData: new Map([[toHex(passkeyData), "Dana's phone"]]) }),
    `Dana's phone (passkey ${fp})`,
  );
  assert.equal(signerLabel(passkey, { byKeyData: new Map([["00", "x"]]) }), `passkey ${fp}`);
  // a name keyed by the label's eight characters names nothing: the key is the identity
  assert.equal(signerLabel(passkey, { byKeyData: new Map([[fp, "x"]]) }), `passkey ${fp}`);
});

test("a stored approval's signer, in either form it is kept, is labelled like the signer it is", () => {
  const names = { byAddress: (a: string) => (a === G ? "alice" : undefined) };
  assert.equal(storedSignerLabel(G, names), `alice (${G})`);
  assert.equal(storedSignerLabel(G), G);
  const d = delegatedSigner(G);
  assert.equal(storedSignerLabel(signerId(d), names), signerLabel(d, names));
  const passkey = externalSigner(C.webauthnVerifier, passkeyData);
  assert.equal(storedSignerLabel(signerId(passkey)), signerLabel(passkey));
  assert.equal(storedSignerLabel("not a signer"), "not a signer");
});

test("the signers a message can be signed by are labelled with the same function", () => {
  const names = { byAddress: (a: string) => (a === G ? "alice" : undefined) };
  assert.equal(messageSignerLabel({ kind: "g-key", address: G }, names), `alice (${G})`);
});

test("the longer check of a passkey is twenty hex characters of the same hash, four groups of five, and only screens carry it", () => {
  const passkey = externalSigner(C.webauthnVerifier, passkeyData);
  const key = ed25519Signer(C.ed25519Verifier, raw);
  const long = passkeyLongCheck(passkeyData);
  assert.match(long, /^[0-9a-f]{5} [0-9a-f]{5} [0-9a-f]{5} [0-9a-f]{5}$/);
  // the same hash as the eight character name: its first eight characters are the name
  assert.equal(long.replaceAll(" ", "").slice(0, 8), passkeyFingerprint(passkeyData));
  // the label that plans and proposal labels are made of stays the short name
  assert.equal(signerLabel(passkey), `passkey ${passkeyFingerprint(passkeyData)}`);
  assert.equal(
    signerLabelChecked(passkey),
    `passkey ${passkeyFingerprint(passkeyData)} [check ${long}]`,
  );
  assert.equal(signerLabelChecked(key), signerLabel(key), "a key has no check");
  const stored = signerId(passkey);
  assert.equal(
    withStoredCheck(stored, storedSignerLabel(stored)),
    `passkey ${passkeyFingerprint(passkeyData)} [check ${long}]`,
  );
  assert.equal(withStoredCheck(G, storedSignerLabel(G)), storedSignerLabel(G));
  assert.deepEqual(passkeyCheckLines([key]), []);
  const lines = passkeyCheckLines([passkey, passkey, key]);
  assert.match(lines[0] ?? "", /only a name/);
  assert.equal(lines.length, 2, "one line for a passkey, however often it is listed");
  assert.ok((lines[1] ?? "").endsWith(long));
});

test("a name remembered for a passkey belongs to the whole key: another key with the same eight characters would not take it", () => {
  const passkey = externalSigner(C.webauthnVerifier, passkeyData);
  const names = { byKeyData: new Map([[toHex(passkeyData), "Dana's phone"]]) };
  assert.match(signerLabel(passkey, names), /^Dana's phone /);
  const other = externalSigner(
    C.webauthnVerifier,
    new Uint8Array([4, ...new Uint8Array(64).fill(8), 9]),
  );
  assert.equal(signerLabel(other, names), signerName(other));
});
