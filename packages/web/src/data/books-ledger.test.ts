import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decimalText, whatItWas } from "./books-ledger.js";

interface Item {
  readonly kind: string;
  readonly delta: string;
  readonly counterparty?: string;
  readonly folded?: number;
}

const items = (
  JSON.parse(
    readFileSync(
      new URL("../../../../web/src/fixtures/treasury/movements-example.json", import.meta.url),
      "utf8",
    ),
  ) as { body: { items: Item[] } }
).body.items;

test("every movement of the example treasury is put in plain words, in or out", () => {
  assert.ok(items.length > 0);
  for (const m of items) {
    const words = whatItWas(m);
    assert.ok(words.length > 3, `no words for a ${m.kind}`);
    assert.doesNotMatch(words, /^(transfer|mint|burn|fee)$/, "a raw kind is not words");
    if (m.kind === "transfer") {
      const incoming = BigInt(m.delta) >= 0n;
      assert.match(words, incoming ? /^Received/ : /^Sent/);
    }
  }
});

test("a payment is named with the other side shortened, and a folded flood is one sentence", () => {
  assert.equal(
    whatItWas({
      kind: "transfer",
      delta: "-12345678",
      counterparty: "GD3DWQHHLCLDEDK3MJXAREIR6HZI3P7JNOU4PSV5AHXQFQI6UK5WECK4",
    }),
    "Sent to GD3DWQHH",
  );
  assert.equal(
    whatItWas({ kind: "transfer", delta: "5", counterparty: "GAIH3ULLFQ4D", folded: 40 }),
    "40 small incoming transfers from GAIH3ULL, added together",
  );
  assert.equal(whatItWas({ kind: "mint", delta: "1000000000" }), "Issued to the treasury");
  assert.equal(whatItWas({ kind: "fee", delta: "-100" }), "Network fee");
});

test("amounts are written with the asset's own decimals", () => {
  assert.equal(decimalText("-12345678", 7), "-1.2345678");
  assert.equal(decimalText("100000000000", 7), "10000");
});
