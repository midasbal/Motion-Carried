import assert from "node:assert/strict";
import { test } from "node:test";
import { dueInSeconds } from "../orders/read.js";
import type { OrderState } from "../orders/terms.js";
import { statusWords } from "./lifecycle.js";

test("a cancelled proposal is said as invalidated (cancelled), any other status as it is", () => {
  const history = (code?: string) => [{ to: "invalidated", ...(code ? { code } : {}) }];
  assert.equal(
    statusWords({ status: "invalidated", history: history("cancelled") }),
    "invalidated (cancelled)",
  );
  assert.equal(statusWords({ status: "invalidated", history: history("expired") }), "invalidated");
  assert.equal(statusWords({ status: "invalidated" }), "invalidated");
  assert.equal(statusWords({ status: "ready", history: history("cancelled") }), "ready");
});

test("an order becomes due a number of seconds after the chain's clock reading, and never once due or finished", () => {
  const order = (nextDue: bigint, paymentsLeft: number): OrderState =>
    ({ nextDue, paymentsLeft }) as unknown as OrderState;
  assert.equal(dueInSeconds(order(1_000n, 3), 940), 60);
  assert.equal(dueInSeconds(order(1_000n, 3), 1_000), undefined);
  assert.equal(dueInSeconds(order(1_000n, 3), 1_500), undefined);
  assert.equal(dueInSeconds(order(1_000n, 0), 100), undefined);
});
