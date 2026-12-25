import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  classicRequest,
  digestRequest,
  entryRequest,
  governanceClassicRequest,
  governanceEntryRequest,
  ordersEntryRequest,
  paidClassicRequest,
  paidEntryRequest,
} from "./independent.js";
import { unreadablePayment } from "./proposals/payments.js";
import {
  type ClassicInput,
  type DigestInput,
  expectedAnswers,
  referenceAnswer,
  type SmartInput,
  type Vector,
  vectorRequests,
} from "./vectors.js";

/**
 * The TypeScript library against the published vectors: every input in
 * contracts/digest-check/vectors.json must give the answers written next to it. The native Rust
 * program and the WebAssembly build run the same file in their own tests.
 */
const file = JSON.parse(
  readFileSync(new URL("../../../contracts/digest-check/vectors.json", import.meta.url), "utf8"),
) as { version: number; counts: Record<string, number>; vectors: Vector[] };

test("the published vectors are the ones the library gives, field by field", () => {
  assert.equal(file.version, 1);
  let ran = 0;
  for (const v of file.vectors) {
    assert.deepEqual(referenceAnswer(v.kind, v.input), v.expected, v.id);
    ran += 1;
  }
  assert.equal(ran, file.vectors.length);
  assert.equal(ran, file.counts.total);
  assert.ok(ran >= 100, `only ${ran} vectors`);
  console.log(`vectors.json: TypeScript ran ${ran} vectors`);
});

test("the vectors cover the kinds, the edges and the refusals the format promises", () => {
  const tags = new Set(file.vectors.flatMap((v) => v.tags));
  for (const want of [
    "payee-muxed-id-0",
    "payee-muxed-id-1",
    "payee-muxed-id-max",
    "payee-contract",
    "amount-1",
    "amount-i128-max",
    "amount-zero",
    "memo-text-max",
    "memo-id-max",
    "memo-hash",
    "memo-return",
    "memo-none",
    "batch-of-1",
    "batch-large",
    "several-chunks",
    "one-chunk",
    "asset-credit4",
    "asset-credit12",
    "credentials-v1",
    "credentials-v2",
    "refused-source-account-credentials",
    "add-signer-ed25519",
    "add-signer-passkey",
    "add-signers",
    "remove-signer",
    "set-expiry",
    "rename-rule",
    "remove-rule",
    "add-rule-threshold",
    "add-rule-weighted-and-limit",
    "add-policy-threshold",
    "remove-policy",
    "set-threshold",
    "set-limit",
    "standing-order-create",
    "standing-order-cancel",
    "summary-differs-signer-key-forged",
    "summary-differs-threshold-forged",
    "unknown-function-on-account",
    "unknown-policy-contract-in-new-rule",
    "operations-not-read",
    "thresholds-and-master",
  ]) {
    assert.ok(tags.has(want), `no vector is tagged ${want}`);
  }
  const decimals = new Set(
    file.vectors.flatMap((v) => {
      const d = (v.input as SmartInput).tokenDecimals;
      return d === undefined ? [] : [d];
    }),
  );
  for (let d = 0; d <= 18; d++) assert.ok(decimals.has(d), `no vector reads ${d} decimals`);
  const accounts = new Set(
    file.vectors.flatMap((v) => (v.kind === "digest" ? [(v.input as DigestInput).account] : [])),
  );
  assert.ok(accounts.size > 20);
  assert.ok(file.vectors.some((v) => v.expected.refused));
});

test("the request lines in the format are the ones the product sends its checkers", () => {
  for (const v of file.vectors) {
    const lines = vectorRequests(v).map((r) => r.line);
    if (v.kind === "digest") {
      const i = v.input as DigestInput;
      assert.deepEqual(lines, [digestRequest(i.account, i.ruleIds, i.payload)], v.id);
    } else if (v.kind === "smart") {
      const i = v.input as SmartInput;
      assert.deepEqual(
        lines,
        [
          entryRequest({
            passphrase: i.passphrase,
            ruleIds: i.ruleIds,
            accountEntry: i.accountEntry,
          }),
          paidEntryRequest(i.accountEntry),
          ordersEntryRequest(i.accountEntry),
          governanceEntryRequest(i.accountEntry),
        ],
        v.id,
      );
    } else {
      const i = v.input as ClassicInput;
      assert.deepEqual(
        lines,
        [
          classicRequest(i.passphrase, i.envelope),
          paidClassicRequest(i.envelope),
          governanceClassicRequest(i.envelope),
        ],
        v.id,
      );
    }
    assert.equal(expectedAnswers(v).length, lines.length, v.id);
  }
});

test("the vectors recorded on the test network carry the answers recorded with them", () => {
  const fixture = (name: string): Record<string, unknown> =>
    JSON.parse(readFileSync(new URL(`../test-data/${name}`, import.meta.url), "utf8"));
  let seen = 0;
  for (const name of ["smart-ed25519.json", "smart-delegated.json", "varial-test-b.json"]) {
    const v = file.vectors.find((x) => x.tags.includes(`recorded-${name}`));
    assert.ok(v, name);
    const f = fixture(name);
    assert.equal(v.expected.account, f.account, name);
    assert.equal(v.expected.payload, f.payload, name);
    assert.equal(v.expected.digest, f.digest, name);
    assert.equal(v.expected.expiryLedger, f.expiryLedger, name);
    seen += 1;
  }
  // The recorded classic proposals: the first one's hash is the one its signatures were made over.
  const first = file.vectors.find((x) => x.tags.includes("recorded-classic.json-0"));
  assert.equal(
    first?.expected.txHash,
    "74910a2106461ecd3acf588fdc0e16bc03addf9b863d5c99bd37c54a02dac5f8",
  );
  assert.equal(seen, 3);
});

test("a payment that cannot be read is written with a question mark by the library, as the checkers write it, and is refused in one sentence", () => {
  const forms = [
    "unreadable-payee-symbol",
    "unreadable-batch-item-without-payee",
    "unreadable-batch-token-not-address",
    "unreadable-batch-list-not-a-list",
  ];
  for (const tag of forms) {
    const v = file.vectors.find((x) => x.tags.includes(tag));
    assert.ok(v, tag);
    const rows = (v.expected.paid ?? []).map((p) => `${p.token}|${p.payee}|${p.amount}`).join(";");
    assert.match(rows, /\?/, tag);
    assert.match(
      unreadablePayment(rows) ?? "",
      /^payment \d+ cannot be read: its (token|payee|amount) is not /,
      tag,
    );
  }
  assert.equal(unreadablePayment("C1|G2|5;C1|G3|7"), undefined);
  assert.equal(unreadablePayment("-"), undefined);
  assert.equal(
    unreadablePayment("C1|G2|5;C1|?|7"),
    "payment 2 cannot be read: its payee is not an address",
  );
  assert.equal(
    unreadablePayment("C1|G2|?"),
    "payment 1 cannot be read: its amount is not a number",
  );
});
