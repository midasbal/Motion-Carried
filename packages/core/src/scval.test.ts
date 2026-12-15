import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, type xdr } from "@stellar/stellar-sdk";
import {
  delegatedSigner,
  ed25519Signer,
  encodeAuthPayload,
  externalSigner,
  signerScVal,
} from "./accounts/signers.js";
import { address, bytes, compareScVal, scMap, scStruct, sym, u32 } from "./scval.js";

const VERIFIER = "CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4";

test("byte strings compare by content, not by XDR bytes", () => {
  // XDR puts a length prefix first, so a longer value sorts after a shorter one there.
  const longer = bytes(Uint8Array.of(1, 2, 3));
  const shorter = bytes(Uint8Array.of(2));
  assert.ok(compareScVal(longer, shorter) < 0);
  assert.ok(Buffer.compare(Buffer.from(longer.toXDR()), Buffer.from(shorter.toXDR())) > 0);
  assert.ok(compareScVal(sym("Delegated"), sym("External")) < 0);
});

test("variants sort in union order and addresses sort accounts before contracts", () => {
  assert.ok(compareScVal(u32(9), bytes(Uint8Array.of(0))) < 0);
  assert.ok(compareScVal(address(Keypair.random().publicKey()), address(VERIFIER)) < 0);
});

test("struct fields sort lexicographically and duplicates are refused", () => {
  const s = scStruct({ signature_payload: u32(1), account: u32(2), context_rule_ids: u32(3) });
  assert.equal(s.type, "scvMap");
  const names = (s as xdr.ScVal & { map: xdr.ScMapEntry[] }).map.map((kv) =>
    kv.key.type === "scvSymbol" ? Buffer.from(kv.key.sym.bytes).toString() : "",
  );
  assert.deepEqual(names, ["account", "context_rule_ids", "signature_payload"]);
  assert.throws(
    () =>
      scMap([
        [u32(1), u32(1)],
        [u32(1), u32(2)],
      ]),
    /Duplicate/,
  );
});

test("an AuthPayload with mixed signer kinds lists Delegated before External", () => {
  const g = Keypair.random().publicKey();
  const key = Keypair.random().rawPublicKey();
  const payload = encodeAuthPayload(
    [0],
    [
      { signer: ed25519Signer(VERIFIER, key), signature: new Uint8Array(64).fill(7) },
      { signer: delegatedSigner(g), signature: new Uint8Array(0) },
    ],
  );
  assert.equal(payload.type, "scvMap");
  const entries = (payload as xdr.ScVal & { map: xdr.ScMapEntry[] }).map;
  const signersMap = entries.find(
    (kv) => kv.key.type === "scvSymbol" && Buffer.from(kv.key.sym.bytes).toString() === "signers",
  );
  assert.ok(signersMap && signersMap.val.type === "scvMap");
  const keys = (signersMap.val as xdr.ScVal & { map: xdr.ScMapEntry[] }).map.map((kv) => kv.key);
  const tags = keys.map((k) =>
    k.type === "scvVec" && k.vec?.[0]?.type === "scvSymbol"
      ? Buffer.from(k.vec[0].sym.bytes).toString()
      : "?",
  );
  assert.deepEqual(tags, ["Delegated", "External"]);
});

test("external keys of different lengths order by content", () => {
  const short = externalSigner(VERIFIER, Uint8Array.of(9));
  const long = externalSigner(VERIFIER, Uint8Array.of(1, 1, 1, 1));
  const payload = encodeAuthPayload(
    [0],
    [
      { signer: short, signature: Uint8Array.of(1) },
      { signer: long, signature: Uint8Array.of(1) },
    ],
  );
  const entries = (payload as xdr.ScVal & { map: xdr.ScMapEntry[] }).map;
  const signersMap = entries.find(
    (kv) => kv.key.type === "scvSymbol" && Buffer.from(kv.key.sym.bytes).toString() === "signers",
  );
  assert.ok(signersMap);
  const first = (signersMap.val as xdr.ScVal & { map: xdr.ScMapEntry[] }).map[0]?.key;
  assert.equal(
    Buffer.from(first?.toXDR() ?? []).toString("hex"),
    Buffer.from(signerScVal(long).toXDR()).toString("hex"),
  );
});

test("the same signer twice is refused", () => {
  const s = ed25519Signer(VERIFIER, Keypair.random().rawPublicKey());
  assert.throws(
    () =>
      encodeAuthPayload(
        [0],
        [
          { signer: s, signature: Uint8Array.of(1) },
          { signer: s, signature: Uint8Array.of(2) },
        ],
      ),
    /twice/,
  );
});
