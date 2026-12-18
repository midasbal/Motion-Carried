import assert from "node:assert/strict";
import { test } from "node:test";
import { parseFeed } from "./watch.js";

const FEED = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"><title>t</title>
<entry><id>urn:event:2</id><title>Proposal 3f9a ready &amp; waiting</title><updated>2026-12-18T10:00:00Z</updated><category term="proposal.ready"/><link rel="alternate" href="https://example.test/p/2"/></entry>
<entry><id>urn:event:1</id><title>Proposal 3f9a created</title><updated>2026-12-18T09:00:00Z</updated><category term="proposal.created"/></entry>
<entry><id>urn:event:0</id><title>no category, ignored</title><updated>2026-12-18T08:00:00Z</updated></entry>
</feed>`;

test("the feed's entries are read in order, with entities decoded and incomplete entries skipped", () => {
  const entries = parseFeed(FEED);
  assert.deepEqual(
    entries.map((e) => [e.id, e.type]),
    [
      ["urn:event:2", "proposal.ready"],
      ["urn:event:1", "proposal.created"],
    ],
  );
  assert.equal(entries[0]?.title, "Proposal 3f9a ready & waiting");
  assert.equal(entries[0]?.link, "https://example.test/p/2");
  assert.equal(entries[1]?.link, undefined);
  assert.deepEqual(parseFeed("not a feed"), []);
});
