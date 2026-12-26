import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, authorizeEntry, hash, Keypair, xdr } from "@stellar/stellar-sdk";
import { fromBase64 } from "../bytes.js";
import type { ClassicAccountInfo } from "../classic/threshold.js";
import { loadFixture, proposalFromFixture } from "../fixtures.js";
import { TESTNET } from "../network.js";
import { bytes, scStruct, vec } from "../scval.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import {
  type Approval,
  assembleAuthEntries,
  type DelegatedApproval,
  signDelegated,
  signDelegatedAsClassic,
  signDelegatedWithWallet,
  signEd25519,
  verifyApproval,
} from "./approvals.js";
import { signaturePayload } from "./digest.js";
import { buildNestedEntry } from "./nested.js";
import {
  addressCredentials,
  type SmartProposal,
  summarizeContexts,
  verifySmartProposal,
} from "./proposal.js";

const VERIFIER = TESTNET_CONTRACTS.ed25519Verifier;

interface EdFixture {
  signatures: { publicKey: string; signature: string }[];
}

test("recorded Ed25519 signatures verify against the recomputed digest", async () => {
  const { proposal } = proposalFromFixture("smart-ed25519.json");
  const fx = loadFixture<EdFixture>("smart-ed25519.json");
  for (const s of fx.signatures) {
    assert.deepEqual(
      await verifyApproval(proposal, { kind: "ed25519", verifier: VERIFIER, ...s }),
      {
        valid: true,
      },
    );
  }
  const first = fx.signatures[0];
  assert.ok(first);
  const flipped = first.signature.replace(/^../, (h) => (h === "ff" ? "00" : "ff"));
  assert.equal(
    (
      await verifyApproval(proposal, {
        kind: "ed25519",
        verifier: VERIFIER,
        publicKey: first.publicKey,
        signature: flipped,
      })
    ).valid,
    false,
  );
});

test("an approval is checked again when the entries are assembled for execution: one whose signature does not hold is refused, though it was stored", async () => {
  const { proposal } = proposalFromFixture("smart-ed25519.json");
  const fx = loadFixture<EdFixture>("smart-ed25519.json");
  const approvals: Approval[] = fx.signatures.map((s) => ({
    kind: "ed25519",
    verifier: VERIFIER,
    ...s,
  }));
  const first = approvals[0] as Approval & { signature: string };
  const spoiled = {
    ...first,
    signature: first.signature.replace(/^../, (h) => (h === "ff" ? "00" : "ff")),
  };
  await assert.rejects(
    () => assembleAuthEntries(proposal, [spoiled, ...approvals.slice(1)]),
    /^Error: Approval refused: /,
  );
});

test("a fresh key signs the digest it derives itself", async () => {
  const { proposal } = proposalFromFixture("smart-ed25519.json");
  const kp = Keypair.random();
  const a = signEd25519(proposal, kp, VERIFIER);
  assert.equal((await verifyApproval(proposal, a)).valid, true);
  assert.throws(
    () => signEd25519({ ...proposal, digest: "00".repeat(32) }, kp, VERIFIER),
    /digest/,
  );
});

test("the signed account entry carries the AuthPayload with every signer", async () => {
  const { proposal } = proposalFromFixture("smart-ed25519.json");
  const fx = loadFixture<EdFixture>("smart-ed25519.json");
  const approvals: Approval[] = fx.signatures.map((s) => ({
    kind: "ed25519",
    verifier: VERIFIER,
    ...s,
  }));
  const entries = await assembleAuthEntries(proposal, approvals);
  assert.equal(entries.length, 1);
  const cred = addressCredentials(entries[0] as xdr.SorobanAuthorizationEntry);
  assert.ok(cred);
  assert.equal(cred.signature.type, "scvMap");
  assert.equal(Address.fromScAddress(cred.address).toString(), proposal.account);
  await assert.rejects(
    () => assembleAuthEntries(proposal, [approvals[0] as Approval, approvals[0] as Approval]),
    /twice/,
  );
});

test("recorded delegated approvals verify, and a changed address or proposal is refused", async () => {
  const { proposal } = proposalFromFixture("smart-delegated.json");
  const fx = loadFixture<{ signedNested: string[] }>("smart-delegated.json");
  for (const entry of fx.signedNested) {
    const e = xdr.SorobanAuthorizationEntry.fromXDR(Buffer.from(entry, "base64"));
    const cred = addressCredentials(e);
    assert.ok(cred);
    const address = Address.fromScAddress(cred.address).toString();
    const a: DelegatedApproval = { kind: "delegated", address, entry };
    assert.deepEqual(await verifyApproval(proposal, a), { valid: true });
    assert.equal(
      (await verifyApproval(proposal, { ...a, address: Keypair.random().publicKey() })).valid,
      false,
    );
    assert.equal(summarizeContexts(e)[0]?.function, "__check_auth");
  }
  const other = proposalFromFixture("smart-ed25519.json").proposal;
  const sample = fx.signedNested[0] as string;
  const addr = Address.fromScAddress(
    addressCredentials(xdr.SorobanAuthorizationEntry.fromXDR(Buffer.from(sample, "base64")))
      ?.address as xdr.ScAddress,
  ).toString();
  assert.equal(
    (await verifyApproval(other, { kind: "delegated", address: addr, entry: sample })).valid,
    false,
  );
});

test("a delegate signs a nested entry with its own key", async () => {
  const { proposal } = proposalFromFixture("smart-delegated.json");
  const kp = Keypair.random();
  const a = await signDelegated(proposal, kp);
  assert.equal(a.address, kp.publicKey());
  assert.deepEqual(await verifyApproval(proposal, a), { valid: true });
  const entries = await assembleAuthEntries(proposal, [a]);
  assert.equal(entries.length, 2);
});

test("a wallet signs the nested entry preimage and its answer is checked before use", async () => {
  const { proposal } = proposalFromFixture("smart-ed25519.json");
  const key = Keypair.random();
  // What the wallet extension does: sign the SHA-256 of the preimage it is shown.
  const wallet = async (preimageXdr: string) => ({
    signature: key.sign(hash(fromBase64(preimageXdr))),
    signerAddress: key.publicKey(),
  });
  const approval = await signDelegatedWithWallet(proposal, key.publicKey(), wallet);
  assert.deepEqual(await verifyApproval(proposal, approval), { valid: true });
  await assert.rejects(
    signDelegatedWithWallet(proposal, key.publicKey(), async (x) => ({
      ...(await wallet(x)),
      signerAddress: Keypair.random().publicKey(),
    })),
    /not with/,
  );
  await assert.rejects(
    signDelegatedWithWallet(proposal, key.publicKey(), async (x) => ({
      ...(await wallet(x)),
      signature: new Uint8Array(64).fill(3),
    })),
    /does not verify/,
  );
});

// ---------------------------------------------------------------- classic multisig delegate

const classicInfo = (id: string, keys: Keypair[], medium: number): ClassicAccountInfo => ({
  id,
  signers: keys.map((k) => ({ key: k.publicKey(), weight: 1, type: "ed25519_public_key" })),
  thresholds: { low: 1, medium, high: medium },
});

/** A nested entry for a classic delegate whose signature vector is whatever the test hands in. */
async function entryWithVector(
  p: SmartProposal,
  delegate: string,
  items: { publicKey: Uint8Array; signature: Uint8Array }[] | ((payload: Uint8Array) => ScItems),
): Promise<DelegatedApproval> {
  const v = verifySmartProposal(p);
  const entry = buildNestedEntry({
    delegate,
    account: p.account,
    preimage: v.preimage,
    expiryLedger: p.expiryLedger,
  });
  const payload = signaturePayload(entry, p.expiryLedger, TESTNET.passphrase);
  const list = typeof items === "function" ? items(payload) : items;
  const signed = await authorizeEntry(
    entry,
    async () => ({
      signatureScVal: vec(
        list.map((s) =>
          scStruct({ public_key: bytes(s.publicKey), signature: bytes(s.signature) }),
        ),
      ),
      address: delegate,
    }),
    p.expiryLedger,
    TESTNET.passphrase,
    delegate,
  );
  return { kind: "delegated", address: delegate, entry: signed.toXDR("base64") };
}
type ScItems = { publicKey: Uint8Array; signature: Uint8Array }[];

test("a classic multisig delegate verifies every signature and its weights when the account is given", async () => {
  const { proposal } = proposalFromFixture("smart-delegated.json");
  const classic = Keypair.random().publicKey();
  const keys = [Keypair.random(), Keypair.random(), Keypair.random()];
  const two = await signDelegatedAsClassic(proposal, classic, [
    keys[0] as Keypair,
    keys[2] as Keypair,
  ]);
  const one = await signDelegatedAsClassic(proposal, classic, [keys[0] as Keypair]);
  const info = classicInfo(classic, keys, 2);
  assert.deepEqual(await verifyApproval(proposal, two), { valid: true });
  assert.deepEqual(await verifyApproval(proposal, two, { classicAccount: info }), { valid: true });
  // One key of a multisig is not a plain G key, and with the account known it is below the threshold.
  assert.deepEqual(await verifyApproval(proposal, one), { valid: true });
  const short = await verifyApproval(proposal, one, { classicAccount: info });
  assert.equal(short.valid, false);
  assert.match(short.reason ?? "", /below the medium threshold/);
  const stranger = classicInfo(classic, [keys[0] as Keypair, Keypair.random()], 1);
  assert.match(
    (await verifyApproval(proposal, two, { classicAccount: stranger })).reason ?? "",
    /not a signer/,
  );
  assert.match(
    (
      await verifyApproval(proposal, two, {
        classicAccount: { ...info, id: Keypair.random().publicKey() },
      })
    ).reason ?? "",
    /another account/,
  );
});

test("a classic delegate vector with a bad, duplicate, unsorted, empty or malformed signature is refused", async () => {
  const { proposal } = proposalFromFixture("smart-delegated.json");
  const classic = Keypair.random().publicKey();
  const [a, b] = [Keypair.random(), Keypair.random()].sort((x, y) =>
    Buffer.compare(x.rawPublicKey(), y.rawPublicKey()),
  ) as [Keypair, Keypair];
  const sign = (k: Keypair, payload: Uint8Array) => ({
    publicKey: k.rawPublicKey(),
    signature: k.sign(Buffer.from(payload)),
  });
  const reason = async (items: (payload: Uint8Array) => ScItems) =>
    (await verifyApproval(proposal, await entryWithVector(proposal, classic, items))).reason ?? "";
  assert.deepEqual(
    await verifyApproval(
      proposal,
      await entryWithVector(proposal, classic, (x) => [sign(a, x), sign(b, x)]),
    ),
    { valid: true },
  );
  assert.match(await reason(() => []), /carries no signature/);
  assert.match(await reason((x) => [sign(a, x), sign(a, x)]), /twice/);
  assert.match(await reason((x) => [sign(b, x), sign(a, x)]), /ascending/);
  assert.match(
    await reason((x) => [
      sign(a, x),
      { publicKey: b.rawPublicKey(), signature: a.sign(Buffer.from(x)) },
    ]),
    /does not verify/,
  );
  assert.match(
    await reason((x) => [{ publicKey: new Uint8Array(31), signature: sign(a, x).signature }]),
    /wrong size/,
  );
});

test("signing is refused for a mainnet proposal in every signing helper", async () => {
  const { proposal } = proposalFromFixture("smart-delegated.json");
  const onMainnet = { ...proposal, network: "mainnet" as const };
  const key = Keypair.random();
  assert.throws(() => signEd25519(onMainnet, key, VERIFIER), /only reads from mainnet/);
  await assert.rejects(signDelegated(onMainnet, key), /only reads from mainnet/);
  await assert.rejects(
    signDelegatedAsClassic(onMainnet, key.publicKey(), [key]),
    /only reads from mainnet/,
  );
  await assert.rejects(
    signDelegatedWithWallet(onMainnet, key.publicKey(), async () => {
      throw new Error("the wallet must not be asked");
    }),
    /only reads from mainnet/,
  );
});
