import assert from "node:assert/strict";
import { test } from "node:test";
import {
  composeClassicPayout,
  createClassicRevocation,
  isClassicChunk,
  type Proposal,
  TESTNET,
} from "@motion-carried/core";
import { Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import { proposalFee } from "./commands/propose.js";
import { type Ctx, makeContext } from "./context.js";
import type { Io } from "./io.js";
import { run } from "./main.js";

const NOW = 1_800_000_000;
const account = Keypair.random().publicKey();
const creator = Keypair.random().publicKey();

function io(): { io: Io; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      out: (t) => void out.push(t),
      err: (t) => void err.push(t),
      terminal: undefined,
      stdinLine: async () => "",
    },
  };
}

/** The fee per operation the signed transaction of a classic chunk offers. */
function feePerOperation(p: Proposal): number[] {
  return p.chunks.map((c) => {
    assert.ok(isClassicChunk(c.signable));
    const tx = TransactionBuilder.fromXDR(c.signable.txXdr, TESTNET.passphrase);
    return Number(tx.fee) / ("operations" in tx ? tx.operations.length : 1);
  });
}

const base = {
  account,
  creator,
  accountSequence: "100",
  networkPassphrase: TESTNET.passphrase,
  network: "testnet" as const,
  now: NOW,
};

test("a classic payout and a revocation carry the fee they were given, and the default is the minimum", () => {
  const lines = [{ to: Keypair.random().publicKey(), amount: "1", asset: { kind: "native" } }];
  const withFee = composeClassicPayout({ ...base, baseFee: "450", lines } as never).proposal;
  assert.deepEqual(feePerOperation(withFee), [450]);
  const without = composeClassicPayout({ ...base, lines } as never).proposal;
  assert.deepEqual(feePerOperation(without), [100]);
  const revoke = createClassicRevocation({
    account,
    creator,
    sequenceToConsume: "101",
    networkPassphrase: TESTNET.passphrase,
    network: "testnet",
    now: NOW,
    baseFee: "300",
  });
  assert.deepEqual(feePerOperation(revoke), [300]);
});

test("the proposal's fee is the one given, or twice the recent 90th percentile, and it is shown", async () => {
  const horizon = (p90: string) =>
    ({ feeStats: async () => ({ fee_charged: { p90 } }) }) as unknown as ReturnType<Ctx["horizon"]>;
  const t = io();
  const ctx = makeContext({}, t.io, {}, { horizon: () => horizon("250") });
  assert.equal(await proposalFee(ctx, undefined), "500");
  assert.match(
    t.err.join(""),
    /NOTE {2}Fee: 500 stroops per operation, 2 times the network's recent/,
  );
  assert.equal(await proposalFee(ctx, "1200"), "1200");
  assert.match(t.err.join(""), /the fee you gave/);
  await assert.rejects(() => proposalFee(ctx, "5"), /between 100 and/);
  await assert.rejects(() => proposalFee(ctx, "12.5"), /whole number of stroops/);
});

test("--fee is refused for a smart treasury and for a nonsense value, before anything is read", async () => {
  const smart = io();
  const code = await run(
    [
      "propose",
      "smart",
      "--treasury",
      `C${"A".repeat(55)}`,
      "--payee",
      `${creator}:1`,
      "--fee",
      "200",
      "--key-stdin",
    ],
    smart.io,
    {},
  );
  assert.equal(code, 2);
  assert.match(smart.err.join(""), /--fee is for a classic treasury/);
  const typo = io();
  assert.equal(
    await run(
      [
        "propose",
        "classic",
        "--treasury",
        account,
        "--payee",
        `${creator}:1`,
        "--fee",
        "20",
        "--key-stdin",
      ],
      typo.io,
      {},
    ),
    2,
  );
  assert.match(typo.err.join(""), /between 100 and/);
});
