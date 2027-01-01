import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { decimalText } from "./treasury.js";

test("a balance in an asset's smallest unit is shown in its own decimals with no trailing zeros", () => {
  assert.equal(decimalText("100000000000", 7), "10000");
  assert.equal(decimalText("12345678", 7), "1.2345678");
  assert.equal(decimalText("5000000", 7), "0.5");
  assert.equal(decimalText("0", 7), "0");
  assert.equal(decimalText("-15000000", 7), "-1.5");
  assert.equal(decimalText("2500", 2), "25");
  assert.equal(decimalText("2505", 2), "25.05");
});

test("the treasury page's audit pack names Verify and links the Verify page, never the first page", () => {
  const here = new URL(".", import.meta.url).pathname.replace("/test/dist/", "/src/");
  const text = readFileSync(`${here.replace("/data/", "/pages/")}treasury.tsx`, "utf8");
  assert.match(text, /<Link href="\/verify">Verify<\/Link>/);
  assert.doesNotMatch(text, /<Link href="\/">/);
  assert.doesNotMatch(text, /on the first page/);
});

test("the treasury page says a wrong network once, and for an unregistered treasury gives the one fix without a Try again", () => {
  const here = new URL(".", import.meta.url).pathname.replace("/test/dist/", "/src/");
  const text = readFileSync(`${here.replace("/data/", "/pages/")}treasury.tsx`, "utf8");
  assert.equal(text.match(/data-testid|testId="treasury-wrong-network"/g) !== null, true);
  assert.equal(
    (text.match(/A smart treasury can be read on the test network only/g) ?? []).length,
    1,
  );
  const fix = /testId="books-not-registered"[\s\S]*?<\/Notice>/.exec(text)?.[0] ?? "";
  assert.match(fix, /carried treasury register/);
  assert.doesNotMatch(fix, /Retry/);
});

test("the treasury page lists each payout once: one payouts section, open ones first, and the private-reads hint links the Private treasuries page", () => {
  const here = new URL(".", import.meta.url).pathname.replace("/test/dist/", "/src/");
  const text = readFileSync(`${here.replace("/data/", "/pages/")}treasury.tsx`, "utf8");
  for (const old of ['title="Proposals"', 'title="Open proposals"']) {
    assert.ok(!text.includes(old), `the page still has a section ${old}`);
  }
  assert.match(text, /data-testid="proposals"/);
  assert.match(text, /data-testid="open-proposals"/);
  assert.match(text, /"Private treasuries page"/);
  assert.match(text, /href="\/tokens"/);
});
