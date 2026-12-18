import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, Operation, StrKey } from "@stellar/stellar-sdk";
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

const propose = (ops: ReturnType<typeof classicPaymentOperations>, seq = "10") =>
  buildClassicProposal({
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
  assert.equal(d.lines.length, 101);
  assert.match(d.lines[100]?.text ?? "", /^100\. 100 XLM to /);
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
