import assert from "node:assert/strict";
import { test } from "node:test";
import type { OrderState } from "./terms.js";
import { notSendableReason, reconciliationProblems } from "./trigger.js";

const order = (over: Partial<OrderState> = {}): OrderState => ({
  token: "T",
  payee: "P",
  amount: 15n,
  periodSeconds: 2_592_000n,
  payments: 12,
  paymentsLeft: 7,
  nextDue: 1_800_000_000n,
  ...over,
});

test("a payment is not sent before it is due, after the last one, or against the contract's own clock", () => {
  assert.equal(notSendableReason(order(), 3, "rent", 1_800_000_000n), undefined);
  assert.equal(notSendableReason(order(), 3, "rent", 1_900_000_000n), undefined);
  assert.match(
    notSendableReason(order(), 3, "rent", 1_799_999_999n) ?? "",
    /next payment of rule 3 \("rent"\) is not due until 2027-01-15 08:00 UTC; the network's clock is at/,
  );
  assert.match(
    notSendableReason(order({ paymentsLeft: 0 }), 3, "rent", 1_900_000_000n) ?? "",
    /has made all 12 of its payments/,
  );
});

const landed = {
  amount: 15n,
  payeeIsTreasury: false,
  payeeBefore: 100n,
  payeeAfter: 115n,
  treasuryBefore: 500n,
  treasuryAfter: 485n,
  leftBefore: 7,
  leftAfter: 6,
};

test("a payment that landed is reconciled by the payee's balance, the treasury's and the order's counter", () => {
  assert.deepEqual(reconciliationProblems(landed), []);
  assert.match(
    reconciliationProblems({ ...landed, payeeAfter: 114n }).join(),
    /payee's balance changed by 14, not by the order's 15/,
  );
  assert.match(
    reconciliationProblems({ ...landed, treasuryAfter: 480n }).join(),
    /treasury's balance fell by 20, not by 15/,
  );
  assert.match(
    reconciliationProblems({ ...landed, leftAfter: 7 }).join(),
    /payments left went from 7 to 7, not by one/,
  );
  assert.equal(
    reconciliationProblems({ ...landed, payeeAfter: 114n, treasuryAfter: 480n, leftAfter: 5 })
      .length,
    3,
  );
});

test("an order that pays the treasury to itself moves no balance and is judged by its counter alone", () => {
  assert.deepEqual(
    reconciliationProblems({
      ...landed,
      payeeIsTreasury: true,
      payeeAfter: 100n,
      treasuryAfter: 500n,
    }),
    [],
  );
});
