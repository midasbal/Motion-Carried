import assert from "node:assert/strict";
import { test } from "node:test";
import { blockedByPrices, NEEDS } from "./plan.js";
import { noteRefusalIn, priceBlock, priceRefusalIn, priceSkipFor } from "./price-block.js";

const SENTENCE =
  "Creating this treasury costs about 388.80 XLM now (about 418 times its usual cost), and the paying account needs 412.30 XLM to start it because a step must offer more than it is finally charged, but it can spend 399.00 XLM. The test network is holding more data than it is meant to, which makes every write and every day of storage far more expensive. Add funds to the account or wait for the fees to fall, then run this again; nothing was sent.";

test("the product's refusal is found inside a command's output and kept to its sentence", () => {
  const found = priceRefusalIn(`{"error":{"code":"usage","message":"${SENTENCE}"}}\n`);
  assert.equal(found, SENTENCE);
  assert.equal(priceRefusalIn("The paying account can spend 5 XLM."), undefined);
  // The plan screen's own line about the cause is not a refusal.
  assert.equal(
    priceRefusalIn(
      "Fees on the test network are about 523 times their usual level. The test network is holding more data than it is meant to, which makes every write and every day of storage far more expensive.",
    ),
    undefined,
  );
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
      /about 3000 times their usual level.*holding more data than it is meant to.*Nothing was sent\./,
      set,
    );
  }
  for (const set of ["proposals-classic", "authority", "web", "mainnet", "transfers", "wallet"]) {
    assert.equal(blockedByPrices(set, extreme), undefined, set);
  }
});

test("while a price refusal is on record only what carries it, or what needs the treasury it would have made, is skipped; anything else still fails", () => {
  priceBlock.reason = undefined;
  try {
    assert.equal(priceSkipFor("the decode shows 12 XLM but the proposal pays 120 XLM"), undefined);
    noteRefusalIn(SENTENCE);
    assert.equal(priceSkipFor(`failed: ${SENTENCE}`), SENTENCE, "its own refusal is a skip");
    assert.equal(priceSkipFor("the treasury is missing: an earlier setup failed"), SENTENCE);
    assert.equal(priceSkipFor("the treasury was not made, so this could not run"), SENTENCE);
    assert.equal(
      priceSkipFor("the decode shows 12 XLM but the proposal pays 120 XLM"),
      undefined,
      "a wrong decode is a failure even under a price spike",
    );
  } finally {
    priceBlock.reason = undefined;
  }
});
