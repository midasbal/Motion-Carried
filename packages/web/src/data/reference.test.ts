import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type AuditPack, parseAuditPack } from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import {
  CLASSIC_EXAMPLE_LINE,
  CLASSIC_EXAMPLE_REASON,
  CLASSIC_REFERENCE_BOOKS_LINE,
  CLASSIC_REFERENCE_TRANSACTIONS,
  CLASSIC_REFERENCE_TREASURY,
  EXAMPLE_FUND_REASON,
  EXAMPLE_LINE,
  EXAMPLE_REASON,
  exampleLineFor,
  exampleReasonFor,
  isExampleTreasury,
  isReferenceTreasury,
  packFromSearch,
  packVerifyPath,
  REFERENCE_PACK_NAMES,
  REFERENCE_PACKS,
  REFERENCE_PAYEE,
  REFERENCE_PAYOUT_PROPOSAL,
  REFERENCE_SITE,
  REFERENCE_TREASURY,
  referenceLink,
  SMART_PACKS_SHELF_LIFE,
  SMART_REFERENCE_CREATED_LEDGER,
  SUGGESTED_AMOUNT,
  SUGGESTED_LABEL,
  smartPacksCheckable,
  WATCH_QUERY,
  watchRefusalLink,
  watchRequested,
} from "./reference.js";

const TREASURY = StrKey.encodeContract(Buffer.alloc(32, 3));

test("on the hosted site the reference treasury opens inside the app, from any other site it opens on the hosted site and says why", () => {
  const here = referenceLink(REFERENCE_SITE, TREASURY);
  assert.deepEqual(here, {
    href: `/treasury/${TREASURY}`,
    hosted: false,
    label: "Open the reference treasury",
  });
  const local = referenceLink("http://127.0.0.1:5173", TREASURY);
  assert.equal(local?.href, `${REFERENCE_SITE}/treasury/${TREASURY}`);
  assert.equal(local?.hosted, true);
  assert.match(local?.label ?? "", /hosted site.*hosted pool/);
});

test("with no reference treasury there is no link, and the committed one is a valid address", () => {
  assert.equal(referenceLink(REFERENCE_SITE, ""), undefined);
  if (REFERENCE_TREASURY !== undefined) {
    assert.ok(
      StrKey.isValidContract(REFERENCE_TREASURY),
      "the committed reference treasury is a smart account address",
    );
  }
});

test("each pack is a static file of the app with one line of its own", () => {
  for (const pack of Object.values(REFERENCE_PACKS)) {
    assert.match(pack.file, /^\/reference\/[a-z-]+\.json$/);
    assert.ok(pack.line.length > 10 && !pack.line.includes("\n"));
  }
});

test("the classic reference says its keys were discarded, never passkeys, and the smart one keeps its own words", () => {
  assert.match(exampleLineFor(CLASSIC_REFERENCE_TREASURY), /The keys that approved its history/);
  assert.match(exampleReasonFor(CLASSIC_REFERENCE_TREASURY), /its keys were discarded/);
  for (const text of [CLASSIC_EXAMPLE_LINE, CLASSIC_EXAMPLE_REASON]) {
    assert.doesNotMatch(text, /passkey/);
    assert.doesNotMatch(text, /[\u2013\u2014]/);
  }
  assert.equal(exampleLineFor(TREASURY), EXAMPLE_LINE);
  assert.equal(exampleReasonFor(undefined), EXAMPLE_REASON);
  assert.match(EXAMPLE_LINE, /passkeys/);
});

test("only the reference treasury is the read-only example, and its two sentences say passkeys were discarded", () => {
  assert.equal(isReferenceTreasury(TREASURY), false);
  assert.equal(isReferenceTreasury(""), false);
  if (REFERENCE_TREASURY !== undefined) assert.equal(isReferenceTreasury(REFERENCE_TREASURY), true);
  for (const line of [EXAMPLE_LINE, EXAMPLE_REASON]) {
    assert.match(line, /read-only example|Off on the read-only example/);
    assert.match(line, /passkeys.*were discarded/);
    assert.doesNotMatch(line, /[\u2013\u2014]/);
  }
});

test("the faucet button of the example is off for its own reason, which is not that a signer is missing", () => {
  assert.match(EXAMPLE_FUND_REASON, /read-only example/);
  assert.match(EXAMPLE_FUND_REASON, /funding it needs no signer/);
  assert.match(EXAMPLE_FUND_REASON, /nobody can pay out of it/);
  assert.match(EXAMPLE_FUND_REASON, /locked up/);
  assert.doesNotMatch(EXAMPLE_FUND_REASON, /nothing that needs a signer|passkeys were discarded/);
  assert.doesNotMatch(EXAMPLE_FUND_REASON, /[\u2013\u2014]/);
  assert.notEqual(EXAMPLE_FUND_REASON, EXAMPLE_REASON);
});

const packFile = (name: string): AuditPack =>
  parseAuditPack(readFileSync(new URL(`../../../public${name}`, import.meta.url), "utf8"));

test("the classic pair is of the classic reference treasury, and the changed pack differs from the honest one in one payee only", () => {
  assert.ok(StrKey.isValidEd25519PublicKey(CLASSIC_REFERENCE_TREASURY));
  const honest = packFile(REFERENCE_PACKS.honest.file);
  const changed = packFile(REFERENCE_PACKS.changed.file);
  assert.equal(honest.statement.treasury, CLASSIC_REFERENCE_TREASURY);
  assert.equal(changed.statement.treasury, CLASSIC_REFERENCE_TREASURY);
  assert.equal(honest.statement.kind, "classic");
  assert.notEqual(honest.digest, changed.digest);
  const movements = (p: AuditPack) =>
    p.statement.assets.flatMap((a) => a.lines.map((l) => l.movement));
  const a = movements(honest);
  const b = movements(changed);
  assert.equal(a.length, b.length);
  const differing = a.filter((m, i) => JSON.stringify(m) !== JSON.stringify(b[i]));
  assert.equal(differing.length, 1, "exactly one movement differs");
  assert.equal(differing[0]?.kind, "transfer");
  assert.equal(honest.proposals.length, 3);
  // Every transaction the app names is on the pack's statement or is the creation of the account.
  const hashes = new Set(a.map((m) => m.txHash));
  for (const t of CLASSIC_REFERENCE_TRANSACTIONS) assert.match(t.hash, /^[0-9a-f]{64}$/);
  const payments = CLASSIC_REFERENCE_TRANSACTIONS.slice(2).map((t) => t.hash);
  for (const h of payments) assert.ok(hashes.has(h), `payment ${h.slice(0, 8)} is in the pack`);
});

test("each of the four sample links on the Verify page names one committed pack, by name only, and opens the file the first page checks", () => {
  assert.deepEqual([...REFERENCE_PACK_NAMES].sort(), [
    "changed",
    "honest",
    "smart-changed",
    "smart-honest",
  ]);
  for (const which of REFERENCE_PACK_NAMES) {
    const path = packVerifyPath(which);
    assert.match(path, /^\/verify\?pack=[a-z-]+$/);
    assert.equal(packFromSearch(path.slice(path.indexOf("?"))), which);
    // The file it loads is the very file the first page's button loads, and it is a pack Verify can read.
    const kind = packFile(REFERENCE_PACKS[which].file).statement.kind;
    assert.equal(kind, which.startsWith("smart") ? "smart" : "classic");
  }
  // A name that is not one of the four, a path, or a URL loads nothing.
  const refused = [
    "",
    "?pack=",
    "?pack=other",
    "?pack=../honest",
    "?pack=https://x/a.json",
    "?file=honest",
  ];
  for (const bad of refused) assert.equal(packFromSearch(bad), undefined, bad);
});

test("the smart pair is still shipped, and the sentence under it says why its chain checks age", () => {
  assert.equal(packFile(REFERENCE_PACKS["smart-honest"].file).statement.kind, "smart");
  assert.equal(packFile(REFERENCE_PACKS["smart-changed"].file).statement.kind, "smart");
  assert.match(SMART_PACKS_SHELF_LIFE, /Soroban RPC/);
  assert.match(SMART_PACKS_SHELF_LIFE, /cannot check/);
  assert.match(SMART_PACKS_SHELF_LIFE, /^Kept as a record/);
  assert.equal(SMART_PACKS_SHELF_LIFE.split(". ").length, 1, "one sentence");
  assert.doesNotMatch(SMART_PACKS_SHELF_LIFE, /[\u2013\u2014]/);
});

test("the smart pair shows only while the RPC still holds the treasury's creation ledger", () => {
  assert.equal(SMART_REFERENCE_CREATED_LEDGER, 6459626);
  assert.equal(smartPacksCheckable(6459626), true, "the oldest ledger is the creation ledger");
  assert.equal(smartPacksCheckable(6000000), true);
  assert.equal(smartPacksCheckable(6459627), false, "one ledger too late");
  assert.equal(smartPacksCheckable(7000000), false);
});

test("both reference treasuries are read-only examples, and a payee is suggested for every page that asks for one", () => {
  assert.equal(isExampleTreasury(REFERENCE_TREASURY ?? ""), true);
  assert.equal(isExampleTreasury(CLASSIC_REFERENCE_TREASURY), true);
  assert.equal(
    isExampleTreasury("CC5MW2BD726WNLVCKBEQ6LGMQFCLX26J4O3XP3YIDYJXNHHXANMNSXR3"),
    false,
  );
  assert.equal(REFERENCE_PAYEE, "GD3DWQHHLCLDEDK3MJXAREIR6HZI3P7JNOU4PSV5AHXQFQI6UK5WECK4");
  assert.equal(SUGGESTED_AMOUNT, "1.5");
  assert.equal(SUGGESTED_LABEL, "First payout");
  assert.doesNotMatch(CLASSIC_REFERENCE_BOOKS_LINE, /[\u2013\u2014]/);
  assert.equal(CLASSIC_REFERENCE_BOOKS_LINE.split(". ").length, 1, "one sentence");
});

test("the link to watch the device refuse a lying pool opens the reference payout proposal with the section open, on the hosted site from any other copy", () => {
  const here = watchRefusalLink(REFERENCE_SITE);
  assert.equal(here?.hosted, false);
  assert.equal(here?.href, `/proposal/${REFERENCE_PAYOUT_PROPOSAL}?watch=lying-pool`);
  const local = watchRefusalLink("http://localhost:4173");
  assert.equal(local?.hosted, true);
  assert.equal(
    local?.href,
    `${REFERENCE_SITE}/proposal/${REFERENCE_PAYOUT_PROPOSAL}?watch=lying-pool`,
  );
  assert.equal(local?.label, "Now let the pool lie");
  assert.equal(here?.label, "Now let the pool lie");
  assert.match(local?.explain ?? "", /hosted site/);
  assert.equal(here?.explain, undefined);
  assert.match(REFERENCE_PAYOUT_PROPOSAL, /^00188b1a[0-9a-f]{56}$/);
  // The page opens its section for exactly the query the link carries, and for no other.
  assert.equal(watchRequested(`?${WATCH_QUERY}`), true);
  assert.equal(watchRequested(`?other=1&${WATCH_QUERY}`), true);
  assert.equal(watchRequested("?watch=something-else"), false);
  assert.equal(watchRequested(""), false);
});
