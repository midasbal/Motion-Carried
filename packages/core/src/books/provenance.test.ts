import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import {
  type Approval,
  assembleAuthEntries,
  signDelegated,
  signDelegatedAsClassic,
} from "../accounts/approvals.js";
import { toHex } from "../bytes.js";
import { loadFixture, proposalFromFixture } from "../fixtures.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import type { HorizonEffect } from "./effects.js";
import {
  authorityEventsOf,
  classicProvenance,
  signersBefore,
  smartProvenance,
} from "./provenance.js";

const PASS = Networks.TESTNET;

test("classic approvers are the signers whose signatures verify, with the weight they had then", () => {
  const treasury = Keypair.random();
  const ben = Keypair.random();
  const cy = Keypair.random();
  const stranger = Keypair.random();
  const tx = new TransactionBuilder(new Account(treasury.publicKey(), "5"), {
    fee: "100",
    networkPassphrase: PASS,
  })
    .addOperation(
      Operation.payment({ destination: ben.publicKey(), asset: Asset.native(), amount: "1" }),
    )
    .setTimeout(60)
    .build();
  tx.sign(ben, cy, stranger);
  const p = classicProvenance(tx.toXDR(), PASS, toHex(tx.hash()), [
    { key: treasury.publicKey(), weight: 1 },
    { key: ben.publicKey(), weight: 2 },
    { key: cy.publicKey(), weight: 1 },
  ]);
  assert.deepEqual(
    p.approvers.map((a) => [a.signer, a.kind, a.weight]),
    [
      [ben.publicKey(), "key", 2],
      [cy.publicKey(), "key", 1],
      [
        `hint:${toHex(StrKey.decodeEd25519PublicKey(stranger.publicKey()).subarray(-4))}`,
        "unmatched",
        undefined,
      ],
    ],
  );
  assert.match(p.approvers[2]?.note ?? "", /No signer of the account at that time/);
});

test("a hint that fits two signers is settled by verifying the signature, and the note says so", () => {
  const treasury = Keypair.random();
  const real = Keypair.random();
  // A different key that ends with the same four bytes (not a usable key, which is the point).
  const raw = new Uint8Array(32).fill(7);
  raw.set(StrKey.decodeEd25519PublicKey(real.publicKey()).subarray(-4), 28);
  const twin = StrKey.encodeEd25519PublicKey(raw);
  const tx = new TransactionBuilder(new Account(treasury.publicKey(), "5"), {
    fee: "100",
    networkPassphrase: PASS,
  })
    .addOperation(Operation.bumpSequence({ bumpTo: "100" }))
    .setTimeout(60)
    .build();
  tx.sign(real);
  const p = classicProvenance(tx.toXDR(), PASS, toHex(tx.hash()), [
    { key: twin, weight: 1 },
    { key: real.publicKey(), weight: 1 },
  ]);
  assert.deepEqual(
    p.approvers.map((a) => a.signer),
    [real.publicKey()],
  );
  assert.match(p.notes[0] ?? "", /fits 2 signers/);
});

test("signers are rebuilt as they were before a given transaction", () => {
  const acct = Keypair.random().publicKey();
  const a = Keypair.random().publicKey();
  const b = Keypair.random().publicKey();
  const eff = (id: string, type: string, key: string, weight?: number): HorizonEffect =>
    ({
      id,
      paging_token: id,
      type,
      created_at: "",
      public_key: key,
      ...(weight === undefined ? {} : { weight }),
    }) as unknown as HorizonEffect;
  const events = authorityEventsOf([
    eff("0000000000000004096-0000000001", "signer_created", a, 1),
    eff("0000000000000004096-0000000002", "signer_created", b, 1),
    eff("0000000000000008192-0000000001", "signer_updated", acct, 0),
    eff("0000000000000012288-0000000001", "signer_removed", b),
  ]);
  const at = (t: bigint) =>
    signersBefore(acct, events, t)
      .map((s) => s.key)
      .sort();
  assert.deepEqual(at(4096n), [acct]);
  assert.deepEqual(at(5000n), [acct, a, b].sort());
  assert.deepEqual(at(9000n), [a, b].sort(), "the account's own key was given weight 0");
  assert.deepEqual(at(20000n), [a]);
});

function smartEnvelope(entries: xdr.SorobanAuthorizationEntry[]): string {
  const payer = Keypair.random();
  const tx = new TransactionBuilder(new Account(payer.publicKey(), "5"), {
    fee: "100",
    networkPassphrase: PASS,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: TESTNET_CONTRACTS.nativeAsset,
        function: "transfer",
        args: [],
        auth: entries,
      }),
    )
    .setTimeout(60)
    .build();
  tx.sign(payer);
  return tx.toXDR();
}

test("a smart payout's approvers come from its signer map: Ed25519 keys, and the rule ids used", async () => {
  const { proposal } = proposalFromFixture("smart-ed25519.json");
  const signatures = loadFixture<{ signatures: { publicKey: string; signature: string }[] }>(
    "smart-ed25519.json",
  ).signatures;
  const approvals: Approval[] = signatures.map((s) => ({
    kind: "ed25519",
    verifier: TESTNET_CONTRACTS.ed25519Verifier,
    ...s,
  }));
  const entries = await assembleAuthEntries(proposal, approvals);
  const p = smartProvenance(smartEnvelope(entries), PASS, "ab".repeat(32), proposal.account, {
    ed25519: [TESTNET_CONTRACTS.ed25519Verifier],
    webauthn: [TESTNET_CONTRACTS.webauthnVerifier],
  });
  assert.equal(p.kind, "smart");
  assert.deepEqual(p.ruleIds, proposal.ruleIds);
  assert.deepEqual(
    p.approvers.map((a) => a.signer).sort(),
    signatures.map((s) => StrKey.encodeEd25519PublicKey(Buffer.from(s.publicKey, "hex"))).sort(),
  );
  assert.ok(p.approvers.every((a) => a.kind === "key"));
});

test("delegated approvers are named, with the keys that signed for a classic multisig delegate", async () => {
  const { proposal } = proposalFromFixture("smart-delegated.json");
  const g = Keypair.random();
  const classic = Keypair.random().publicKey();
  const k1 = Keypair.random();
  const k2 = Keypair.random();
  const approvals = [
    await signDelegated(proposal, g),
    await signDelegatedAsClassic(proposal, classic, [k1, k2]),
  ];
  const entries = await assembleAuthEntries(proposal, approvals);
  const p = smartProvenance(smartEnvelope(entries), PASS, "cd".repeat(32), proposal.account, {
    ed25519: [],
    webauthn: [],
  });
  const by = (kind: string) => p.approvers.filter((a) => a.kind === kind).map((a) => a.signer);
  assert.deepEqual(by("delegate").sort(), [g.publicKey(), classic].sort());
  assert.deepEqual(
    by("delegate-key").sort(),
    [k1.publicKey(), g.publicKey(), k2.publicKey()].sort(),
  );
});

test("a transaction with no entry of the treasury is called unrecognized, not guessed at", () => {
  const p = smartProvenance(
    smartEnvelope([]),
    PASS,
    "ef".repeat(32),
    TESTNET_CONTRACTS.nativeAsset,
    {
      ed25519: [],
      webauthn: [],
    },
  );
  assert.equal(p.kind, "unrecognized");
  assert.match(p.notes[0] ?? "", /No authorization entry/);
});
