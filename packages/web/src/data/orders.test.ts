import assert from "node:assert/strict";
import { test } from "node:test";
import { sendOrderPayment } from "./orders.js";
import { fakePool, testApp } from "./test-support.js";

test("on the main network nothing is sent from the page: the answer is the read-only sentence, before any read or faucet", async () => {
  const app = testApp(fakePool({}), undefined, { VITE_NETWORK: "mainnet" });
  const out = await sendOrderPayment(app, `C${"A".repeat(55)}`, 3, () => {
    throw new Error("nothing should be done");
  });
  assert.equal(out.kind, "refused");
  assert.match(out.kind === "refused" ? out.text : "", /mainnet|main network/i);
});
