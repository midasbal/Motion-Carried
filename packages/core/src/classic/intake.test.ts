import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Account,
  Asset,
  Keypair,
  Memo,
  Operation,
  StrKey,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { createAdoptedClassicProposal, createClassicProposal } from "../proposals/create.js";
import type { Proposal } from "../proposals/model.js";
import { adoptClassicXdr, IntakeRefused, intakeSignedXdrs } from "./intake.js";
import { type ClassicProposal, parseClassicProposal } from "./proposal.js";
import type { ClassicAccountInfo } from "./threshold.js";

const PASS = "Test SDF Network ; September 2015";
const NOW = 1_800_000_000;
const treasury = Keypair.random();
const keys = [Keypair.random(), Keypair.random(), Keypair.random()];
const outsider = Keypair.random();
const info = (sequence = "100"): ClassicAccountInfo & { sequence: string } => ({
  id: treasury.publicKey(),
  sequence,
  signers: keys.map((k) => ({ key: k.publicKey(), weight: 1, type: "ed25519_public_key" })),
  thresholds: { low: 1, medium: 2, high: 2 },
});
const pay = (to = Keypair.random().publicKey()) =>
  Operation.payment({ destination: to, asset: Asset.native(), amount: "5" });

function proposal(groups = 1): Proposal {
  return createClassicProposal({
    account: treasury.publicKey(),
    creator: keys[0]?.publicKey() as string,
    accountSequence: "100",
    groups: Array.from({ length: groups }, () => [pay()]),
    networkPassphrase: PASS,
    network: "testnet",
    now: NOW,
  });
}
/** What a wallet gives back: the chunk's envelope with signatures added. */
const signedBy = (chunk: ClassicProposal, ...by: Keypair[]): string => {
  const tx = parseClassicProposal(chunk);
  tx.sign(...by);
  return tx.toXDR();
};
const chunkOf = (p: Proposal, i = 0): ClassicProposal => p.chunks[i]?.signable as ClassicProposal;

test("signatures from a wallet-signed transaction become approvals for the signers they belong to", () => {
  const p = proposal();
  const r = intakeSignedXdrs(
    p,
    [signedBy(chunkOf(p), keys[1] as Keypair, keys[2] as Keypair)],
    info(),
  );
  assert.deepEqual(
    r.sessions.map((s) => s.signer).sort(),
    [keys[1]?.publicKey(), keys[2]?.publicKey()].sort(),
  );
  assert.equal(r.partial.length, 0);
  assert.equal(r.sessions[0]?.approvals[0]?.scheme, "classic");
});

test("a signature from a key that is not a signer, or that does not verify, is set aside with a reason", () => {
  const p = proposal();
  const tx = parseClassicProposal(chunkOf(p));
  tx.sign(outsider, keys[0] as Keypair);
  const forged = parseClassicProposal(chunkOf(p));
  forged.signatures.push(
    new xdr.DecoratedSignature({
      hint: StrKey.decodeEd25519PublicKey(keys[1]?.publicKey() as string).subarray(-4),
      signature: Buffer.alloc(64, 7),
    }),
  );
  const r = intakeSignedXdrs(p, [tx.toXDR(), forged.toXDR()], info());
  assert.deepEqual(
    r.sessions.map((s) => s.signer),
    [keys[0]?.publicKey()],
  );
  assert.ok(r.notes.some((n) => /matches no signer/.test(n)));
  assert.ok(r.notes.some((n) => /does not verify/.test(n)));
});

test("a transaction whose hash differs from every chunk is refused, and says when the slot is the same", () => {
  const p = proposal();
  const c = chunkOf(p);
  const other = new TransactionBuilder(new Account(treasury.publicKey(), "100"), {
    fee: "100",
    networkPassphrase: PASS,
    timebounds: { minTime: c.minTime, maxTime: c.maxTime },
  })
    .addOperation(pay())
    .addMemo(Memo.text("changed by the wallet"))
    .build();
  other.sign(keys[0] as Keypair);
  assert.throws(
    () => intakeSignedXdrs(p, [other.toXDR()], info()),
    (e: Error) =>
      e instanceof IntakeRefused &&
      /same account and sequence number as chunk 1 but different content/.test(e.message),
  );
  assert.throws(() => intakeSignedXdrs(p, ["not xdr"], info()), /not a transaction envelope/);
});

test("with several chunks a signer must cover all of them; partial coverage is reported, not posted", () => {
  const p = proposal(2);
  const both = [
    signedBy(chunkOf(p, 0), keys[0] as Keypair, keys[1] as Keypair),
    signedBy(chunkOf(p, 1), keys[0] as Keypair),
  ];
  const r = intakeSignedXdrs(p, both, info());
  assert.deepEqual(
    r.sessions.map((s) => s.signer),
    [keys[0]?.publicKey()],
  );
  assert.deepEqual(r.partial, [{ signer: keys[1]?.publicKey(), chunks: [1], of: 2 }]);
  assert.equal(r.sessions[0]?.approvals.length, 2);
});

const adoptable = (
  over: {
    source?: string;
    seq?: string;
    maxTime?: number | null;
    ops?: ReturnType<typeof pay>[];
  } = {},
) => {
  const b = new TransactionBuilder(
    new Account(over.source ?? treasury.publicKey(), over.seq ?? "100"),
    {
      fee: "100",
      networkPassphrase: PASS,
      ...(over.maxTime === null
        ? {}
        : { timebounds: { minTime: 0, maxTime: over.maxTime ?? NOW + 3600 } }),
    },
  );
  for (const o of over.ops ?? [pay()]) b.addOperation(o);
  if (over.maxTime === null) b.setTimeout(0);
  return b.build();
};

test("an unsigned transaction made elsewhere is adopted into a proposal with its own hash", () => {
  const tx = adoptable();
  tx.sign(keys[0] as Keypair);
  const r = adoptClassicXdr(tx.toXDR(), info(), PASS, NOW);
  assert.equal(r.chunk.txHash, Buffer.from(tx.hash()).toString("hex"));
  assert.equal(parseClassicProposal(r.chunk).signatures.length, 0);
  assert.ok(r.notes.some((n) => /1 signature\. They are not imported/.test(n)));
  const p = createAdoptedClassicProposal({
    chunk: r.chunk,
    creator: keys[0]?.publicKey() as string,
    network: "testnet",
    now: NOW,
  });
  assert.equal(p.chunks.length, 1);
});

test("adoption refuses, in plain words, a wrong source, other accounts' operations, no expiry, a used sequence and an operation it cannot decode", () => {
  const refused = (tx: ReturnType<typeof adoptable>, re: RegExp, acct = info()): void =>
    assert.throws(
      () => adoptClassicXdr(tx.toXDR(), acct, PASS, NOW),
      (e: Error) => e instanceof IntakeRefused && re.test(e.message),
    );
  refused(adoptable({ source: outsider.publicKey() }), /not the treasury/);
  refused(
    adoptable({
      ops: [
        Operation.payment({
          destination: outsider.publicKey(),
          asset: Asset.native(),
          amount: "1",
          source: outsider.publicKey(),
        }),
      ],
    }),
    /Operation 1 \(payment\) is made on behalf of G.*not the treasury/,
  );
  refused(adoptable({ maxTime: 0 }), /no expiry/);
  refused(adoptable({ maxTime: NOW - 5 }), /already passed/);
  refused(adoptable({ seq: "50" }), /already been used or passed/);
  refused(
    adoptable({ ops: [Operation.claimClaimableBalance({ balanceId: "00".repeat(36) })] }),
    /cannot decode every operation/,
  );
  const far = adoptClassicXdr(adoptable({ seq: "103" }).toXDR(), info(), PASS, NOW);
  assert.ok(far.notes.some((n) => /after 3 other transactions/.test(n)));
});
