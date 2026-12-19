import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Asset,
  Keypair,
  Operation,
  type Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { carriedFee } from "./fee.js";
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
