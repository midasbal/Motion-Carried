import assert from "node:assert/strict";
import { test } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import { TESTNET_CONTRACTS as C } from "../testnet-contracts.js";
import { passkeyFingerprint } from "./passkey-signer.js";
import { messageSignerLabel, signerLabel, storedSignerLabel } from "./signer-label.js";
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
    signerLabel(passkey, { byFingerprint: new Map([[fp, "Dana's phone"]]) }),
    `Dana's phone (passkey ${fp})`,
  );
  assert.equal(
    signerLabel(passkey, { byFingerprint: new Map([["00000000", "x"]]) }),
    `passkey ${fp}`,
  );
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
