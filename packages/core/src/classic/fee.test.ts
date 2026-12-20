import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Asset,
  Keypair,
  Operation,
  type Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { carriedFee, feePayerRefusal } from "./fee.js";
import { buildClassicProposal, feeBump, parseClassicProposal } from "./proposal.js";

const PASS = "Test SDF Network ; September 2015";

function signedChunk(fee: string, signers: Keypair[]): Transaction {
  const treasury = Keypair.random();
  const built = buildClassicProposal({
    account: treasury.publicKey(),
    accountSequence: "100",
    operations: [
      Operation.payment({
        destination: Keypair.random().publicKey(),
        asset: Asset.native(),
        amount: "5",
      }),
      Operation.payment({
        destination: Keypair.random().publicKey(),
        asset: Asset.native(),
        amount: "6",
      }),
    ],
    networkPassphrase: PASS,
    baseFee: fee,
  });
  const tx = parseClassicProposal(built);
  for (const k of signers) tx.sign(k);
  return tx;
}

test("the proposal carries a modest fee and the bump wraps the signed transaction unchanged at the market rate", () => {
  const signers = [Keypair.random(), Keypair.random()];
  const inner = signedChunk("150", signers);
  assert.equal(inner.fee, "300", "the carried fee is 150 per operation for two operations");
  const carried = carriedFee(inner.toXDR(), PASS);
  assert.deepEqual(carried, { total: 300n, operations: 2 });
  const payer = Keypair.random();
  const bump = feeBump(inner, payer, "4000", PASS);
  // The fee source is the executor, the inner source is still the treasury, and the executor pays
  // for the operations and the wrapper at the market rate.
  assert.equal(bump.feeSource, payer.publicKey());
  assert.equal(bump.innerTransaction.source, inner.source);
  assert.equal(bump.fee, String(4000 * 3));
  // The signed transaction is untouched: same hash, same two signatures, still valid for the signers.
  assert.equal(
    Buffer.from(bump.innerTransaction.hash()).toString("hex"),
    Buffer.from(inner.hash()).toString("hex"),
  );
  assert.equal(bump.innerTransaction.signatures.length, 2);
  for (const [i, k] of signers.entries()) {
    assert.ok(
      k.verify(inner.hash(), bump.innerTransaction.signatures[i]?.signature as unknown as Buffer),
    );
  }
  // Only the payer signs the wrapper.
  assert.equal(bump.signatures.length, 1);
  assert.ok(payer.verify(bump.hash(), bump.signatures[0]?.signature as unknown as Buffer));
});

test("a bump below the inner fee rate is refused by the builder, so the market rate never undercuts what was signed", () => {
  const inner = signedChunk("500", [Keypair.random()]);
  assert.throws(() =>
    TransactionBuilder.buildFeeBumpTransaction(Keypair.random(), "100", inner, PASS),
  );
});

test("a key that cannot sign alone or whose account cannot cover the whole bid is refused as a fee payer", () => {
  const key = Keypair.random().publicKey();
  const account = (weight: number, low = 1) => ({
    signers: [{ key, weight }],
    thresholds: { low_threshold: low },
  });
  assert.equal(feePayerRefusal(account(1), key, 5_000n, 1_200n), undefined);
  assert.equal(
    feePayerRefusal(account(1), key, 1_200n, 1_200n),
    undefined,
    "exactly the bid is enough",
  );
  assert.match(
    feePayerRefusal(account(0), key, 5_000n, 1_200n) ?? "",
    /cannot sign for its own account alone/,
  );
  assert.match(feePayerRefusal(account(1, 2), key, 5_000n, 1_200n) ?? "", /low threshold is 2/);
  const short = feePayerRefusal(account(1), key, 500n, 1_200n) ?? "";
  assert.match(short, /holds 0\.00005 XLM above its reserve/);
  assert.match(short, /bids up to 0\.00012 XLM/);
  assert.match(feePayerRefusal(account(1), key, -300n, 1_200n) ?? "", /holds 0 XLM/);
});
