import assert from "node:assert/strict";
import test from "node:test";
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import type { Proposal } from "./model.js";
import { purposeOf } from "./purpose.js";

const TREASURY = "C".padEnd(56, "A");

const smart = (...contracts: string[]) =>
  ({
    kind: "smart",
    treasury: TREASURY,
    chunks: contracts.map((contract, index) => ({
      index,
      state: "pending",
      signable: { call: { contract, function: "f", args: [] } },
    })),
  }) as unknown as Pick<Proposal, "kind" | "chunks" | "treasury">;

const classic = (...ops: ReturnType<typeof Operation.payment>[]) => {
  const source = Keypair.random();
  const builder = new TransactionBuilder(new Account(source.publicKey(), "1"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  });
  for (const op of ops) builder.addOperation(op);
  const tx = builder.setTimeout(0).build();
  return {
    kind: "classic",
    treasury: source.publicKey(),
    chunks: [
      {
        index: 0,
        state: "pending",
        signable: { txXdr: tx.toEnvelope().toXDR("base64"), networkPassphrase: Networks.TESTNET },
      },
    ],
  } as unknown as Pick<Proposal, "kind" | "chunks" | "treasury">;
};

test("a smart call on another contract is a payout, and a call on the treasury itself is governance", () => {
  assert.equal(purposeOf(smart("CTOKEN".padEnd(56, "A"))), "payout");
  assert.equal(purposeOf(smart(TREASURY)), "governance");
});

test("the most serious chunk decides: governance over payout", () => {
  assert.equal(purposeOf(smart("CTOKEN".padEnd(56, "A"), TREASURY)), "governance");
});

test("a classic payment is a payout, a signer change is governance, anything else is maintenance", () => {
  const to = Keypair.random().publicKey();
  assert.equal(
    purposeOf(classic(Operation.payment({ destination: to, asset: Asset.native(), amount: "1" }))),
    "payout",
  );
  assert.equal(
    purposeOf(classic(Operation.setOptions({ lowThreshold: 1 }) as never)),
    "governance",
  );
  assert.equal(
    purposeOf(classic(Operation.manageData({ name: "note", value: "x" }) as never)),
    "maintenance",
  );
  assert.equal(
    purposeOf(
      classic(
        Operation.manageData({ name: "note", value: "x" }) as never,
        Operation.payment({ destination: to, asset: Asset.native(), amount: "1" }),
      ),
    ),
    "payout",
  );
});

test("a chunk that cannot be read is maintenance, never an error", () => {
  const broken = {
    kind: "classic",
    treasury: "G".padEnd(56, "A"),
    chunks: [
      {
        index: 0,
        state: "pending",
        signable: { txXdr: "not xdr", networkPassphrase: Networks.TESTNET },
      },
    ],
  } as unknown as Pick<Proposal, "kind" | "chunks" | "treasury">;
  assert.equal(purposeOf(broken), "maintenance");
});
