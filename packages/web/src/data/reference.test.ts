import assert from "node:assert/strict";
import { test } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import { REFERENCE_PACKS, REFERENCE_SITE, REFERENCE_TREASURY, referenceLink } from "./reference.js";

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
