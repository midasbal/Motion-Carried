import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { sha256 } from "../accounts/digest.js";
import { toHex, utf8 } from "../bytes.js";
import {
  checkProposerProof,
  proposerMessage,
  SEP53_PREFIX,
  sep53Hash,
  signProposer,
} from "./proof.js";

const p = (creator: string) => ({
  id: "ab".repeat(32),
  network: "testnet" as const,
  treasury: "CDCNN77A4UQTJ2GEP6DQ22VFHFRPYOZRZVGQD746WOWQRMH3QWACYWZL",
  creator,
});

test("the proof message names the proposal, network and treasury, and is signed the SEP-53 way", () => {
  const k = Keypair.random();
  const msg = proposerMessage(p(k.publicKey()));
  assert.match(msg, /^Motion Carried proposal (ab){32} on testnet for C/);
  assert.equal(toHex(sep53Hash("hello")), toHex(sha256(utf8(`${SEP53_PREFIX}hello`))));
  assert.equal(SEP53_PREFIX, "Stellar Signed Message:\n");
  const proof = signProposer(p(k.publicKey()), k);
  assert.deepEqual(checkProposerProof(p(k.publicKey()), proof), { ok: true });
});

test("a proof fails for another proposal, another key, a malformed signature or an unknown kind", () => {
  const k = Keypair.random();
  const other = Keypair.random();
  const proof = signProposer(p(k.publicKey()), k);
  assert.equal(checkProposerProof({ ...p(k.publicKey()), id: "cd".repeat(32) }, proof).ok, false);
  assert.equal(
    checkProposerProof({ ...p(k.publicKey()), treasury: other.publicKey() }, proof).ok,
    false,
  );
  assert.match(
    checkProposerProof(p(other.publicKey()), proof).reason ?? "",
    /different key than the creator/,
  );
  assert.match(
    checkProposerProof(p(k.publicKey()), { ...proof, signature: "zz" } as typeof proof).reason ??
      "",
    /64 bytes of hex/,
  );
  assert.match(
    checkProposerProof(p(k.publicKey()), { kind: "nope" } as never).reason ?? "",
    /Unknown/,
  );
  assert.match(
    checkProposerProof(p(k.publicKey()), {
      kind: "ed25519",
      publicKey: "GBAD",
      signature: "00".repeat(64),
    }).reason ?? "",
    /not a valid G address/,
  );
});

test("an approval proof only has to name the creator; the approvals carry the cryptography", () => {
  assert.deepEqual(
    checkProposerProof(p("external:V:ab"), { kind: "approval", signer: "external:V:ab" }),
    { ok: true },
  );
  assert.equal(
    checkProposerProof(p("external:V:ab"), { kind: "approval", signer: "external:V:cd" }).ok,
    false,
  );
});
