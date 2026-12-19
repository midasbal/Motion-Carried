import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, Operation } from "@stellar/stellar-sdk";
import { classicOperationsOf } from "./compose.js";
import type { PayeeLine } from "./list.js";

test("two native lines to one account being created make one createAccount and one payment", () => {
  const d = Keypair.random().publicKey();
  const mk = (amount: string, n: number): PayeeLine => ({
    line: n,
    to: d,
    amount,
    asset: { kind: "native" },
  });
  const ops = classicOperationsOf([mk("3", 1), mk("4", 2)], new Set([d]));
  assert.equal(ops.length, 2);
  const kinds = ops.map((o) => Operation.fromXDRObject(o).type);
  assert.deepEqual(kinds, ["createAccount", "payment"]);
  // The record of creations spans transactions: a later transaction pays.
  const created = new Set<string>();
  assert.equal(
    Operation.fromXDRObject(classicOperationsOf([mk("3", 1)], new Set([d]), created)[0] as never)
      .type,
    "createAccount",
  );
  assert.equal(
    Operation.fromXDRObject(classicOperationsOf([mk("4", 2)], new Set([d]), created)[0] as never)
      .type,
    "payment",
  );
});
