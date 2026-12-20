import assert from "node:assert/strict";
import { test } from "node:test";
import { type Horizon, xdr } from "@stellar/stellar-sdk";
import { classicSpendable } from "../govern/classic.js";
import { DEFAULT_BASE_RESERVE_STROOPS, readBaseReserve } from "./reserve.js";
import { describeResultCodes, resultCodesOfXdr } from "./result.js";

const wrap = (result: xdr.TransactionResultResult): string =>
  new xdr.TransactionResult({
    feeCharged: xdr.Int64.fromString("100"),
    result,
    ext: xdr.TransactionResultExt.v0(),
  }).toXDR("base64");

const underfunded = xdr.OperationResult.opInner(
  xdr.OperationResultTr.payment(xdr.PaymentResult.paymentUnderfunded()),
);
const paid = xdr.OperationResult.opInner(
  xdr.OperationResultTr.payment(xdr.PaymentResult.paymentSuccess()),
);

test("a failed transaction's result XDR names the operations that did not succeed, and nothing else", () => {
  const codes = resultCodesOfXdr(wrap(xdr.TransactionResultResult.txFailed([paid, underfunded])));
  assert.deepEqual(codes, { transaction: "tx_failed", operations: ["payment_underfunded"] });
  assert.equal(describeResultCodes(codes ?? {}), "tx_failed (payment_underfunded)");
});

test("a refused transaction's result XDR gives its code alone, and an unreadable one gives nothing", () => {
  assert.deepEqual(resultCodesOfXdr(wrap(xdr.TransactionResultResult.txBadSeq())), {
    transaction: "tx_bad_seq",
  });
  assert.equal(resultCodesOfXdr("not xdr"), undefined);
});

test("the base reserve is the network's own, and the usual 0.5 XLM only when it cannot be read", async () => {
  const ledgers = (answer: () => Promise<unknown>) =>
    ({
      ledgers: () => {
        const q = { order: () => q, limit: () => q, call: answer };
        return q;
      },
    }) as unknown as Horizon.Server;
  assert.equal(
    await readBaseReserve(
      ledgers(async () => ({ records: [{ base_reserve_in_stroops: 7_000_000 }] })),
    ),
    7_000_000n,
  );
  assert.equal(
    await readBaseReserve(
      ledgers(async () => {
        throw new Error("down");
      }),
    ),
    DEFAULT_BASE_RESERVE_STROOPS,
  );
});

test("what an account can spend is its balance less its offers and its reserve at the reserve given", () => {
  const account = {
    balances: [{ asset_type: "native", balance: "10.0000000", selling_liabilities: "1.0000000" }],
    subentry_count: 3,
  };
  // (2 + 3) entries at 0.5 XLM is 2.5 XLM; at 1 XLM it is 5 XLM.
  assert.equal(classicSpendable(account, 5_000_000n), 65_000_000n);
  assert.equal(classicSpendable(account, 10_000_000n), 40_000_000n);
});
