import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { stillWaitingText } from "./text.js";

/** The page source, read the way the other source guards read it (the tests run from test/dist). */
const page = (name: string): string =>
  readFileSync(new URL(`../../../src/pages/${name}`, import.meta.url), "utf8");

test("propose and govern say what is happening while a post is in flight, and never that nothing was sent", () => {
  for (const file of ["propose.tsx", "govern-panel.tsx"]) {
    const text = page(file);
    assert.match(text, /Waiting for your passkey\.\.\./, `${file} names the passkey prompt`);
    assert.match(text, /Posting to the pool\.\.\./, `${file} names the post`);
    assert.match(text, /sends=\{posting\}/, `${file} marks the post as a step that sends`);
  }
  // The line a sending step shows carries no claim that nothing was sent.
  assert.doesNotMatch(stillWaitingText("the pool", 14, true), /Nothing was sent/);
  assert.match(stillWaitingText("the pool", 14, false), /Nothing was sent/);
});

test("the rent page keeps Restore off when nothing is archived, and says why", () => {
  const text = page("rent.tsx");
  assert.match(text, /disabled=\{busy \|\| archived === 0\}/);
  assert.match(text, /Nothing is archived, so there is nothing to restore\./);
  // The health text points at a part that exists on the rent page, never at the treasury page's link.
  assert.doesNotMatch(text, /Extend or restore rent, below/);
});

test("turning private reads off has its own confirmation, not the one the other actions share", () => {
  const text = page("access.tsx");
  assert.match(text, /name="access-confirm-off"/);
  assert.match(text, /disabled=\{blockedOff\}/);
  assert.match(text, /action\.kind === "off" \? confirmedOff : confirmed/);
});

test("a saved token's row holds one button, Remove, so the first button of the row is the one that removes", () => {
  const text = page("tokens.tsx");
  const row = /<li key=[\s\S]*?<\/li>/.exec(text)?.[0] ?? "";
  assert.ok(row.length > 0, "the saved row is in the page");
  assert.match(row, /<ShortId [^>]*copy=\{false\}/);
  assert.equal((row.match(/<button\b/g) ?? []).length, 1);
});

test("the inspect page names the server it waits for, not a pool it does not use", () => {
  const text = page("inspect.tsx");
  assert.ok(!/from the network and the pool/.test(text));
  assert.match(text, /from="Horizon"/);
  assert.equal(
    stillWaitingText("the account from Horizon", 12),
    "Horizon is slow to answer (12 s). Nothing was sent. It may still answer.",
  );
});
