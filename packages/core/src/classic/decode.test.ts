import assert from "node:assert/strict";
import { test } from "node:test";
import { Asset, Claimant, Keypair, Memo, Operation, StrKey } from "@stellar/stellar-sdk";
import { TESTNET } from "../network.js";
import { describeClassic } from "./decode.js";
import {
  addClassicSigner,
  classicPaymentOperations,
  removeClassicSigner,
  setClassicThresholds,
} from "./operations.js";
import { buildClassicProposal } from "./proposal.js";

const treasury = Keypair.random();
const keys = [Keypair.random(), Keypair.random(), Keypair.random()];
const raw = (n: number): Uint8Array => new Uint8Array(32).fill(n);
const PAYEE = StrKey.encodeEd25519PublicKey(raw(9));
const NOW = 1_800_000_000;

const propose = (ops: ReturnType<typeof classicPaymentOperations>, seq = "10", memo?: Memo) =>
  buildClassicProposal({
    ...(memo ? { memo } : {}),
    account: treasury.publicKey(),
    accountSequence: seq,
    operations: ops,
    networkPassphrase: TESTNET.passphrase,
    minTime: 0,
    maxTime: NOW + 7200,
  });

const account = (members: readonly Keypair[], medium = 2, high = 2, seq = "10") => ({
  id: treasury.publicKey(),
  sequence: seq,
  signers: members.map((k) => ({ key: k.publicKey(), weight: 1, type: "ed25519_public_key" })),
  thresholds: { low: 1, medium, high },
});

test("a classic payment shows the amount, the destination and the threshold it needs", () => {
  const muxed = StrKey.encodeMed25519PublicKey(
    new Uint8Array([...raw(9), 0, 0, 0, 0, 0, 0, 0x10, 0x92]),
  );
  const d = describeClassic(propose(classicPaymentOperations([{ to: muxed, amount: "12.5" }])), {
    now: NOW,
    account: account(keys),
  });
  assert.match(d.lines[0]?.text ?? "", /^Send 12\.5 XLM to .*muxed id 4242/);
  assert.equal(d.requirement.category, "medium");
  assert.equal(d.requirement.required, 2);
  assert.match(d.requirement.text, /weight 2 \(the medium threshold\) out of 3/);
  assert.match(d.expiry.text, /Expires at 2027-.*about 2\.0 hours from now/);
  assert.match(d.sequence.text, /sequence number 11, the next one/);
  assert.match(d.walletChecks[0]?.shows ?? "", /transaction hash every signer signs is 0x/);
  assert.equal(d.warnings.length, 0);
});

test("a batch of 100 payments gets a total and one line per payee", () => {
  const lines = Array.from({ length: 100 }, (_, i) => ({ to: PAYEE, amount: `${i + 1}` }));
  const d = describeClassic(propose(classicPaymentOperations(lines)));
  assert.match(d.lines[0]?.text ?? "", /^Batch payout: 100 payments, 5050 XLM in total\./);
  assert.equal(d.lines.length, 102, "100 payees, the header and the memo line");
  assert.match(d.lines[100]?.text ?? "", /^100\. 100 XLM to /);
  assert.equal(d.lines[101]?.text, "No memo");
  assert.throws(() => classicPaymentOperations([{ to: PAYEE, amount: "0" }]), /positive amount/);
  assert.throws(() => classicPaymentOperations([{ to: "nope", amount: "1" }]), /G or M address/);
  const issued = classicPaymentOperations([{ to: PAYEE, amount: "3" }], {
    code: "USDC",
    issuer: StrKey.encodeEd25519PublicKey(raw(3)),
  });
  assert.match(describeClassic(propose(issued)).lines[0]?.text ?? "", /Send 3 USDC issued by/);
});

test("signer and threshold changes need the high threshold and warn about lockouts", () => {
  const newKey = Keypair.random().publicKey();
  const add = describeClassic(propose([addClassicSigner(newKey, 1)]), { account: account(keys) });
  assert.equal(add.requirement.category, "high");
  assert.equal(add.hasPower, true);
  assert.match(add.lines[0]?.text ?? "", /^Add signer G.* with weight 1\./);
  assert.match(add.lines[1]?.text ?? "", /After this change: 4 signers, total weight 4/);
  assert.deepEqual(add.warnings, []);

  const remove = describeClassic(propose([removeClassicSigner(keys[2]?.publicKey() ?? "")]), {
    account: account(keys),
  });
  assert.match(remove.lines[0]?.text ?? "", /^Remove signer G.* \(weight 1\)\./);
  assert.equal(remove.warnings.length, 0, "two signers left still reach a threshold of 2");

  const lock = describeClassic(
    propose([
      removeClassicSigner(keys[2]?.publicKey() ?? ""),
      removeClassicSigner(keys[1]?.publicKey() ?? ""),
    ]),
    { account: account(keys) },
  );
  assert.equal(
    lock.warnings.find((w) => w.code === "classic-locks-payments")?.severity,
    "critical",
  );

  const raise = describeClassic(propose([setClassicThresholds({ medium: 4, high: 4 })]), {
    account: account(keys),
  });
  assert.equal(
    raise.warnings.find((w) => w.code === "classic-locks-payments")?.severity,
    "critical",
  );
  assert.match(raise.lines[0]?.text ?? "", /Set thresholds: medium 4, high 4\./);

  const lower = describeClassic(propose([setClassicThresholds({ medium: 1 })]), {
    account: account(keys),
  });
  assert.ok(lower.warnings.some((w) => w.code === "classic-lowers-threshold"));

  const weight = describeClassic(propose([addClassicSigner(keys[0]?.publicKey() ?? "", 2)]), {
    account: account(keys),
  });
  assert.match(weight.lines[0]?.text ?? "", /Change the weight of signer G.* from 1 to 2\./);
});

test("an account merge is a critical warning and other operations are named or flagged", () => {
  const merge = describeClassic(propose([Operation.accountMerge({ destination: PAYEE })]));
  assert.equal(
    merge.warnings.find((w) => w.code === "classic-account-merge")?.severity,
    "critical",
  );
  assert.equal(merge.requirement.category, "high");
  const bump = describeClassic(propose([Operation.bumpSequence({ bumpTo: "99999" })]));
  assert.match(bump.lines[0]?.text ?? "", /sequence number to 99999/);
  assert.equal(bump.requirement.category, "low");
  const odd = describeClassic(propose([Operation.inflation()]));
  assert.equal(odd.warnings[0]?.code, "unrecognized-operation");
});

test("expiry and sequence read correctly when time has passed or the account moved", () => {
  const p = propose(classicPaymentOperations([{ to: PAYEE, amount: "1" }]));
  assert.match(describeClassic(p, { now: NOW + 9000 }).expiry.text, /^Expired at/);
  assert.match(
    describeClassic(p, { now: NOW, account: account(keys, 2, 2, "11") }).sequence.text,
    /can never run/,
  );
  assert.match(
    describeClassic(p, { now: NOW, account: account(keys, 2, 2, "5") }).sequence.text,
    /earlier proposals must run first/,
  );
});

test("the structured lines carry the full recipient and asset issuer", () => {
  const issuer = StrKey.encodeEd25519PublicKey(raw(3));
  const issued = classicPaymentOperations([{ to: PAYEE, amount: "3" }], { code: "USDC", issuer });
  const d = describeClassic(propose(issued));
  const values = d.lines[0]?.values ?? [];
  assert.equal(values.find((v) => v.role === "payee")?.full, PAYEE);
  assert.equal(values.find((v) => v.role === "asset-issuer")?.full, issuer);
  const add = describeClassic(propose([addClassicSigner(keys[0]?.publicKey() ?? "", 1)]));
  assert.ok(
    (add.lines[0]?.text ?? "").includes(keys[0]?.publicKey() ?? ""),
    "the whole signer key",
  );
});

test("the memo is always shown, in a batch too", () => {
  const pay = classicPaymentOperations([{ to: PAYEE, amount: "1" }]);
  assert.equal(describeClassic(propose(pay)).memo.text, "No memo");
  const withMemo = describeClassic(propose(pay, "10", Memo.text("invoice 7")));
  assert.equal(withMemo.memo.text, 'Memo (text): "invoice 7"');
  assert.equal(withMemo.lines.at(-1)?.text, 'Memo (text): "invoice 7"');
  assert.match(describeClassic(propose(pay, "10", Memo.id("42"))).memo.text, /Memo \(id\): 42/);
  const batch = [
    Operation.payment({ destination: PAYEE, asset: Asset.native(), amount: "1" }),
    Operation.payment({ destination: PAYEE, asset: Asset.native(), amount: "2" }),
  ];
  assert.match(describeClassic(propose(batch)).lines[0]?.text ?? "", /^Batch payout/);
});

test("dangerous and unknown operations are critical warnings", () => {
  const offer = describeClassic(
    propose([
      Operation.manageSellOffer({
        selling: Asset.native(),
        buying: new Asset("USDC", StrKey.encodeEd25519PublicKey(raw(3))),
        amount: "10",
        price: "1",
      }),
    ]),
  );
  assert.equal(
    offer.warnings.find((w) => w.code === "classic-dangerous-operation")?.severity,
    "critical",
  );
  assert.equal(offer.hasPower, true);
  const claim = describeClassic(
    propose([
      Operation.createClaimableBalance({
        asset: Asset.native(),
        amount: "5",
        claimants: [new Claimant(PAYEE)],
      }),
    ]),
  );
  assert.equal(
    claim.warnings.find((w) => w.code === "classic-dangerous-operation")?.severity,
    "critical",
  );
  const odd = describeClassic(propose([Operation.inflation()]));
  assert.equal(odd.warnings[0]?.severity, "critical");
  const path = describeClassic(
    propose([
      Operation.pathPaymentStrictSend({
        sendAsset: Asset.native(),
        sendAmount: "1",
        destination: PAYEE,
        destAsset: new Asset("USDC", StrKey.encodeEd25519PublicKey(raw(3))),
        destMin: "1",
      }),
    ]),
  );
  assert.equal(path.warnings.find((w) => w.code === "classic-path-payment")?.severity, "critical");
});

test("a sequence bump warns, and a bump to zero says it consumes the sequence number", () => {
  const big = describeClassic(propose([Operation.bumpSequence({ bumpTo: "5000000" })]));
  assert.match(
    big.warnings.find((w) => w.code === "classic-bump-sequence")?.message ?? "",
    /invalidates every pending proposal of this account/,
  );
  const zero = describeClassic(propose([Operation.bumpSequence({ bumpTo: "0" })]));
  assert.match(
    zero.lines[0]?.text ?? "",
    /Consumes this sequence number: every other pending transaction at this or an earlier sequence stops working/,
  );
  assert.equal(zero.warnings.length, 0);
});

test("the lockout check counts only signers that can sign a transaction", () => {
  const hash = "ab".repeat(32);
  const info = {
    id: treasury.publicKey(),
    sequence: "10",
    signers: [
      { key: keys[0]?.publicKey() ?? "", weight: 1, type: "ed25519_public_key" },
      { key: hash, weight: 5, type: "sha256_hash" },
    ],
    thresholds: { low: 1, medium: 2, high: 2 },
  };
  const d = describeClassic(propose([setClassicThresholds({ low: 1 })]), { account: info });
  assert.equal(
    d.warnings.find((w) => w.code === "classic-locks-payments")?.severity,
    "critical",
    "weight 6 in total but only 1 can sign",
  );
  assert.match(d.requirement.text, /out of 1 available/);
});

test("switching off the only key of an account with zero thresholds is a lockout", () => {
  const info = {
    id: treasury.publicKey(),
    sequence: "10",
    signers: [{ key: treasury.publicKey(), weight: 1, type: "ed25519_public_key" }],
    thresholds: { low: 0, medium: 0, high: 0 },
  };
  const d = describeClassic(propose([Operation.setOptions({ masterWeight: 0 })]), {
    account: info,
  });
  assert.equal(
    d.warnings.find((w) => w.code === "classic-locks-payments")?.severity,
    "critical",
    "a threshold of 0 still needs one signature of weight above 0",
  );
});

test("a change that locks both payments and the signer list says both", () => {
  const d = describeClassic(propose([setClassicThresholds({ medium: 9, high: 9 })]), {
    account: account(keys, 2, 2),
  });
  assert.deepEqual(
    d.warnings.filter((w) => w.code.startsWith("classic-locks")).map((w) => w.code),
    ["classic-locks-payments", "classic-locks-governance"],
  );
});
