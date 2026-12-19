import assert from "node:assert/strict";
import { test } from "node:test";
import { Account, Asset, Keypair, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { canonicalJson } from "../proposals/canonical.js";
import { createClassicProposal } from "../proposals/create.js";
import { verifyProposal } from "../proposals/model.js";
import { classifyClassicSubmitError } from "../proposals/run.js";
import { describeClassic } from "./decode.js";
import {
  chooseInnerFee,
  chooseMarketFee,
  describeFee,
  INNER_FEE_CAP,
  MARKET_FEE_CAP,
  parseBaseFee,
  stroopsAsXlm,
} from "./fee.js";
import { adoptClassicXdr, IntakeRefused } from "./intake.js";
import { buildClassicProposal, parseClassicProposal } from "./proposal.js";
import type { ClassicAccountInfo } from "./threshold.js";

const PASS = "Test SDF Network ; September 2015";
const NOW = 1_800_000_000;
const treasury = Keypair.random();
const signer = Keypair.random();
const info: ClassicAccountInfo & { sequence: string } = {
  id: treasury.publicKey(),
  sequence: "100",
  signers: [{ key: signer.publicKey(), weight: 1, type: "ed25519_public_key" }],
  thresholds: { low: 1, medium: 1, high: 1 },
};
const pay = (): ReturnType<typeof Operation.payment> =>
  Operation.payment({
    destination: Keypair.random().publicKey(),
    asset: Asset.native(),
    amount: "5",
  });

function built(
  operations: ReturnType<typeof Operation.payment>[],
  over: Record<string, unknown> = {},
  maxTime = NOW + 3600,
): string {
  const b = new TransactionBuilder(new Account(treasury.publicKey(), "100"), {
    fee: "100",
    networkPassphrase: PASS,
    timebounds: { minTime: 0, maxTime },
    ...over,
  });
  for (const op of operations) b.addOperation(op);
  return b.build().toXDR();
}

test("L2: a bump to a number far above the account is critical, a small one a warning", () => {
  const decode = (bumpTo: string) =>
    describeClassic(
      buildClassicProposal({
        account: treasury.publicKey(),
        accountSequence: "100",
        operations: [Operation.bumpSequence({ bumpTo })],
        networkPassphrase: PASS,
        maxTime: NOW + 3600,
      }),
      { account: info },
    ).warnings.find((w) => w.code.startsWith("classic-bump-sequence"));
  assert.equal(decode("150")?.severity, "warning");
  assert.equal(decode("150")?.code, "classic-bump-sequence");
  const huge = decode("9000000000000000000");
  assert.equal(huge?.severity, "critical");
  assert.equal(huge?.code, "classic-bump-sequence-huge");
  assert.match(huge?.message ?? "", /unable to send anything again/);
});

test("L13: account flags are named, not a number", () => {
  const d = describeClassic(
    buildClassicProposal({
      account: treasury.publicKey(),
      accountSequence: "100",
      operations: [Operation.setOptions({ setFlags: 1 | 8, clearFlags: 2 })],
      networkPassphrase: PASS,
      maxTime: NOW + 3600,
    }),
  );
  const text = d.lines.map((l) => l.text).join("\n");
  assert.match(text, /set authorization required, clawback enabled, clear authorization revocable/);
  assert.doesNotMatch(text, /set 9/);
});

test("L10: ledger bounds, a minimum sequence and extra signers are refused, plain time bounds are not", () => {
  const proposal = (over: Record<string, unknown>) =>
    adoptClassicXdr(built([pay()], over), info, PASS, NOW);
  assert.doesNotThrow(() => proposal({}));
  assert.throws(
    () => proposal({ ledgerbounds: { minLedger: 1, maxLedger: 90_000_000 } }),
    /ledger bounds/,
  );
  assert.throws(() => proposal({ minAccountSequence: "50" }), /minimum-sequence/);
  assert.throws(() => proposal({ minAccountSequenceAge: 10 }), /minimum-sequence/);
  assert.throws(() => proposal({ extraSigners: [Keypair.random().publicKey()] }), /extra signer/);
  // Also when a proposal is read from anywhere, not only when taken in.
  const { chunk } = adoptClassicXdr(built([pay()]), info, PASS, NOW);
  const withBounds = new TransactionBuilder(new Account(treasury.publicKey(), "100"), {
    fee: "100",
    networkPassphrase: PASS,
    timebounds: { minTime: 0, maxTime: NOW + 3600 },
    ledgerbounds: { minLedger: 1, maxLedger: 90_000_000 },
  })
    .addOperation(pay())
    .build();
  assert.throws(
    () =>
      parseClassicProposal({
        ...chunk,
        txXdr: withBounds.toXDR(),
        txHash: Buffer.from(withBounds.hash()).toString("hex"),
      }),
    /ledger bounds/,
  );
});

test("L11: adopting a transaction caps how far away its expiry may be", () => {
  const thirtyOneDays = NOW + 31 * 24 * 3600;
  assert.throws(
    () => adoptClassicXdr(built([pay()], {}, thirtyOneDays), info, PASS, NOW),
    (e) => e instanceof IntakeRefused && /more than 30 days/.test(e.message),
  );
  assert.doesNotThrow(() =>
    adoptClassicXdr(built([pay()], {}, NOW + 29 * 24 * 3600), info, PASS, NOW),
  );
});

test("L3: the proposal's fee is the network's median with a low cap, the market fee is 1.5 times the 90th percentile, and an explicit fee wins", async () => {
  const stats = (p50: string, p90 = "100") =>
    ({ feeStats: async () => ({ fee_charged: { p50, p90 } }) }) as never;
  assert.equal((await chooseInnerFee(stats("100"))).baseFee, "100");
  assert.equal((await chooseInnerFee(stats("350"))).baseFee, "350");
  assert.equal((await chooseInnerFee(stats("1"))).baseFee, "100", "never below the minimum");
  assert.equal(
    (await chooseInnerFee(stats("9999999999"))).baseFee,
    String(INNER_FEE_CAP),
    "a low cap",
  );
  assert.ok(INNER_FEE_CAP <= 10_000);
  assert.match((await chooseInnerFee(stats("350"))).basis, /median/);
  const down = {
    feeStats: async () => {
      throw new Error("down");
    },
  } as never;
  const inner = await chooseInnerFee(down);
  assert.equal(inner.baseFee, "100");
  assert.match(inner.basis, /could not be read/);
  assert.equal((await chooseInnerFee(stats("100"), "350")).baseFee, "350");
  assert.equal((await chooseMarketFee(stats("100", "100"))).baseFee, "150");
  assert.equal((await chooseMarketFee(stats("1", "5000"))).baseFee, "7500");
  assert.equal((await chooseMarketFee(stats("1", "1"))).baseFee, "100", "never below the minimum");
  assert.equal(
    (await chooseMarketFee(stats("1", "9999999999"))).baseFee,
    String(MARKET_FEE_CAP),
    "capped",
  );
  assert.equal((await chooseMarketFee(down)).baseFee, "100");
  assert.equal((await chooseMarketFee(stats("1", "100"), "900")).baseFee, "900");
  assert.throws(() => parseBaseFee("12.5"), /whole number/);
  assert.throws(() => parseBaseFee("50"), /between 100/);
  assert.throws(() => parseBaseFee("2000000"), /between 100/);
});

test("L3: the fee line says the likely cost and who pays, and never a maximum", () => {
  const text = describeFee(200n, 1);
  assert.match(text, /about 0\.00002 XLM/);
  assert.match(text, /200 stroops per operation, 1 operation\)/);
  assert.match(text, /treasury pays nothing/);
  assert.match(text, /fee-bump/);
  assert.doesNotMatch(text, /at most|maximum|1000000|1,000,000/i);
  assert.equal(stroopsAsXlm(10_000_000n), "1");
  assert.equal(stroopsAsXlm(123n), "0.0000123");
});

test("L4: a transaction that landed and failed is told apart from one the network refused, and from no answer", () => {
  const rejected = (code: string) => ({
    response: { data: { extras: { result_codes: { transaction: code } } } },
  });
  assert.equal(classifyClassicSubmitError(rejected("tx_failed")).kind, "landed-failed");
  assert.equal(
    classifyClassicSubmitError(rejected("tx_fee_bump_inner_failed")).kind,
    "landed-failed",
  );
  assert.equal(classifyClassicSubmitError(rejected("tx_bad_seq")).kind, "rejected");
  assert.equal(classifyClassicSubmitError(rejected("tx_insufficient_fee")).kind, "rejected");
  assert.equal(classifyClassicSubmitError(rejected("tx_too_late")).kind, "rejected");
  assert.equal(classifyClassicSubmitError(new Error("socket hang up")).kind, "no-answer");
});

test("a classic proposal whose XDR text happens to look like a secret seed is not refused", () => {
  const BARE = /S[A-Z2-7]{55}/;
  // A setOptions with no fields set encodes to a long run of zero bytes, which base64 writes as A.
  // Depending on the closing time that run is preceded by an S, and the bare pattern then matches.
  let found: ReturnType<typeof createClassicProposal> | undefined;
  for (let i = 0; i < 400 && !found; i++) {
    const p = createClassicProposal({
      account: treasury.publicKey(),
      creator: treasury.publicKey(),
      accountSequence: "100",
      groups: [[Operation.setOptions({})]],
      networkPassphrase: PASS,
      network: "testnet",
      now: NOW + i,
    });
    if (BARE.test(canonicalJson(p))) found = p;
  }
  assert.ok(found, "the trigger shape was not reproduced");
  assert.doesNotThrow(() => verifyProposal(found as never));
});

test("the same shape with a manageData next to it still verifies", () => {
  for (let i = 0; i < 70; i++) {
    const p = createClassicProposal({
      account: treasury.publicKey(),
      creator: treasury.publicKey(),
      accountSequence: "100",
      groups: [[Operation.manageData({ name: "note", value: "x" }), Operation.setOptions({})]],
      networkPassphrase: PASS,
      network: "testnet",
      now: NOW + i,
    });
    assert.doesNotThrow(() => verifyProposal(p));
  }
});

test("classic confirm lines print every address in full, never abbreviated", () => {
  const dest = Keypair.random().publicKey();
  const issuer = Keypair.random().publicKey();
  const d = describeClassic(
    buildClassicProposal({
      account: treasury.publicKey(),
      accountSequence: "100",
      operations: [
        Operation.createAccount({ destination: dest, startingBalance: "5" }),
        Operation.payment({
          destination: dest,
          asset: new Asset("USDX", issuer),
          amount: "1",
        }),
        Operation.accountMerge({ destination: dest }),
        Operation.setOptions({ inflationDest: dest }),
      ],
      networkPassphrase: PASS,
      maxTime: NOW + 3600,
    }),
    { account: info },
  );
  const text = d.lines.map((l) => l.text);
  assert.ok(text.filter((t) => t.includes(dest)).length >= 4, text.join(" | "));
  assert.ok(
    text.some((t) => t.includes(issuer)),
    "the issuer is in full",
  );
  for (const t of text) assert.ok(!/\.\.\.|\u2026/.test(t), `abbreviated: ${t}`);
});
