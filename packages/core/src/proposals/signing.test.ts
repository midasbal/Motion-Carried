import assert from "node:assert/strict";
import { test } from "node:test";
import { Asset, hash, Keypair, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import type { RuleView } from "../accounts/rules.js";
import { externalSigner } from "../accounts/signers.js";
import { toBase64 } from "../bytes.js";
import { intakeSignedXdrs } from "../classic/intake.js";
import { proposalFromFixture } from "../fixtures.js";
import { TESTNET_CONTRACTS as C } from "../testnet-contracts.js";
import { createClassicProposal } from "./create.js";
import { openProposal } from "./lifecycle.js";
import { newProposal, type Proposal } from "./model.js";
import type { SmartState } from "./revalidate.js";
import {
  classicSigningText,
  delegatedPreimages,
  intakeDelegatedSignatures,
  passkeyCredentialsOf,
  sessionOf,
  signSessionWithKey,
} from "./signing.js";

const NOW = 1_800_000_000;

function smart(fixture = "smart-delegated.json"): Proposal {
  const { proposal } = proposalFromFixture(fixture);
  return openProposal(
    newProposal({
      kind: "smart",
      network: "testnet",
      creator: "GAAAA",
      createdAt: NOW,
      chunks: [proposal],
    }),
    NOW,
  );
}

/** What a wallet's signAuthEntry does: sign the hash of the preimage it was shown. */
const walletSigns = (key: Keypair, preimageXdr: string): string =>
  toBase64(key.sign(hash(Buffer.from(preimageXdr, "base64"))));

test("a delegated key's wallet is shown each chunk's exact preimage, and its signatures come back as an approval", async () => {
  const p = smart();
  const key = Keypair.random();
  const shown = delegatedPreimages(p, key.publicKey());
  assert.equal(shown.length, p.chunks.length);
  assert.match(shown[0]?.description ?? "", new RegExp(key.publicKey()));
  assert.deepEqual(
    delegatedPreimages(p, key.publicKey()),
    shown,
    "asked twice it is the same text",
  );
  const session = await intakeDelegatedSignatures(
    p,
    key.publicKey(),
    shown.map((s) => walletSigns(key, s.preimageXdr)),
  );
  assert.equal(session.signer, `delegated:${key.publicKey()}`);
  assert.equal(session.approvals.length, p.chunks.length);
  assert.equal(session.approvals[0]?.scheme, "smart");
});

test("a pasted signature that is the wrong count, not base64, the wrong size, another key's or another entry's is refused with its chunk", async () => {
  const p = smart();
  const key = Keypair.random();
  const [shown] = delegatedPreimages(p, key.publicKey());
  assert.ok(shown);
  const good = walletSigns(key, shown.preimageXdr);
  const refuses = (signatures: string[], pattern: RegExp) =>
    assert.rejects(intakeDelegatedSignatures(p, key.publicKey(), signatures), pattern);
  await refuses([], /one signature per chunk.*1 chunk and 0 were given/);
  await refuses([good, good], /1 chunk and 2 were given/);
  await refuses(["!!!"], /Chunk 1: That is not a base64 signature/);
  await refuses([toBase64(new Uint8Array(10))], /Chunk 1: A signature is 64 bytes; this one is 10/);
  await refuses([walletSigns(Keypair.random(), shown.preimageXdr)], /Chunk 1: .*does not verify/);
  const other = delegatedPreimages(p, Keypair.random().publicKey())[0];
  await refuses(
    [walletSigns(key, (other as { preimageXdr: string }).preimageXdr)],
    /Chunk 1: .*does not verify/,
  );
  await assert.rejects(
    intakeDelegatedSignatures(classic(), key.publicKey(), [good]),
    /smart treasury/,
  );
});

const rule = (ids: readonly number[], signers: RuleView["signers"]): SmartState => ({
  ledger: 1,
  wasmHash: "aa",
  rules: ids.map((id) => ({
    id,
    name: `rule ${id}`,
    scope: { kind: "default" },
    validUntil: null,
    signers,
    policies: [],
  })),
});

test("the passkeys that can approve are the passkey signers of the rules the proposal uses, nothing else", () => {
  const p = smart("smart-ed25519.json");
  const id = new Uint8Array([9, 8, 7, 6]);
  const key = new Uint8Array(65).fill(5);
  key[0] = 4;
  const keyData = new Uint8Array([...key, ...id]);
  const ruleIds =
    (p.chunks[0]?.signable as { ruleIds: readonly number[] } | undefined)?.ruleIds ?? [];
  const passkey = externalSigner(C.webauthnVerifier, keyData);
  const found = passkeyCredentialsOf(
    rule([...ruleIds, 99], [passkey, externalSigner(C.ed25519Verifier, new Uint8Array(32))]),
    p,
  );
  assert.equal(found.length, 1);
  assert.deepEqual([...(found[0]?.credentialId ?? [])], [...id]);
  assert.deepEqual([...(found[0]?.publicKey65 ?? [])], [...key]);
  assert.equal(found[0]?.verifier, C.webauthnVerifier);
  assert.equal(found[0]?.keyDataHex, Buffer.from(keyData).toString("hex"));
  // a rule the proposal does not use, a verifier the product does not pin, and no state give none
  assert.deepEqual(passkeyCredentialsOf(rule([99], [passkey]), p), []);
  assert.deepEqual(
    passkeyCredentialsOf(rule(ruleIds, [externalSigner(C.thresholdPolicy, keyData)]), p),
    [],
  );
  assert.deepEqual(passkeyCredentialsOf(undefined, p), []);
});

const treasury = Keypair.random();
const signers = [Keypair.random(), Keypair.random()];
function classic(): Proposal {
  return createClassicProposal({
    account: treasury.publicKey(),
    creator: signers[0]?.publicKey() as string,
    accountSequence: "100",
    groups: [
      [
        Operation.payment({
          destination: Keypair.random().publicKey(),
          asset: Asset.native(),
          amount: "5",
        }),
      ],
    ],
    networkPassphrase: "Test SDF Network ; September 2015",
    network: "testnet",
    now: NOW,
  });
}

test("the text to sign in any wallet is the chunks' unsigned transactions, and what comes back goes through the one intake", async () => {
  const p = classic();
  const texts = classicSigningText(p);
  assert.equal(texts.length, 1);
  assert.equal(texts[0]?.networkPassphrase, "Test SDF Network ; September 2015");
  const signed = TransactionBuilder.fromXDR(
    texts[0]?.txXdr ?? "",
    texts[0]?.networkPassphrase ?? "",
  );
  signed.sign(signers[1] as Keypair);
  const got = intakeSignedXdrs(p, [signed.toXDR()], {
    id: treasury.publicKey(),
    signers: signers.map((k) => ({ key: k.publicKey(), weight: 1, type: "ed25519_public_key" })),
    thresholds: { low: 1, medium: 2, high: 2 },
  });
  assert.equal(got.sessions[0]?.signer, signers[1]?.publicKey());
  assert.throws(() => classicSigningText(smart()), /classic/);
});

test("a key signs every chunk of either kind of proposal, and a session names its signer", async () => {
  const key = signers[0] as Keypair;
  const c = await signSessionWithKey(classic(), key, undefined);
  assert.equal(c.signer, key.publicKey());
  const s = await signSessionWithKey(smart("smart-ed25519.json"), Keypair.random(), "ed25519");
  assert.match(s.signer, /^external:/);
  assert.throws(() => sessionOf([]), /no chunks/);
});
