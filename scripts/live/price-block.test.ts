import assert from "node:assert/strict";
import { test } from "node:test";
import { blockedByPrices, NEEDS } from "./plan.js";
import { priceBlock, priceRefusalIn } from "./price-block.js";

const SENTENCE =
  "The test network's storage is over its target, so its fees for writing and keeping data are far above their usual level: a deployment costs 266.7 times and keeping an entry longer 99.9 times what this product's cost figures were measured at on 19 December 2026 (read 2026-12-22T15:00:00Z). Creating this treasury is estimated at 900 XLM and the paying account can spend 50 XLM. Nothing was sent: fund the account with more, or wait for the fees to fall.";

test("the product's refusal is found inside a command's output and kept to its sentence", () => {
  const found = priceRefusalIn(`{"error":{"code":"usage","message":"${SENTENCE}"}}\n`);
  assert.ok(found?.startsWith("The test network's storage is over its target"), found);
  assert.ok(found?.endsWith("Nothing was sent"), found);
  assert.equal(priceRefusalIn("The paying account can spend 5 XLM."), undefined);
  assert.equal(priceBlock.reason, undefined, "nothing is remembered until a run notes it");
});

test("a set that needs a new smart treasury is blocked only when no root can fund its accounts; classic and read-only sets never are", () => {
  const today = { deploy: 407.4, rent: 99.9 };
  const extreme = { deploy: 3000, rent: 800 };
  for (const set of Object.keys(NEEDS)) assert.equal(blockedByPrices(set, today), undefined, set);
  for (const set of ["safe", "health", "story", "govern", "web-create"]) {
    const why = blockedByPrices(set, extreme);
    assert.match(
      why ?? "",
      /storage is over its target.*deployment costs 3000 times.*Nothing was sent/,
      set,
    );
  }
  for (const set of ["proposals-classic", "authority", "web", "mainnet", "transfers", "wallet"]) {
    assert.equal(blockedByPrices(set, extreme), undefined, set);
  }
});
