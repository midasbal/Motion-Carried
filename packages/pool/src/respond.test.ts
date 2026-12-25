import assert from "node:assert/strict";
import { test } from "node:test";
import { clientAddress, limiterKey, nestingOf, readBody } from "./respond.js";

test("an IPv6 client is counted by its /64, so rotating inside its range is still one client", () => {
  assert.equal(limiterKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), "2001:db8:1:2::/64");
  assert.equal(limiterKey("2001:db8:1:2:1111:2222:3333:4444"), "2001:db8:1:2::/64");
  assert.equal(limiterKey("2001:db8::1"), "2001:db8:0:0::/64");
  assert.notEqual(limiterKey("2001:db8:1:3::1"), limiterKey("2001:db8:1:2::1"));
  assert.equal(limiterKey("::ffff:10.1.2.3"), "10.1.2.3");
  assert.equal(limiterKey("10.1.2.3"), "10.1.2.3");
  assert.equal(limiterKey("unknown"), "unknown");
});

const withHeaders = (h: Record<string, string>): Request =>
  new Request("http://pool.test/v1/health", { headers: h });

test("a visitor cannot choose the address the pool counts them by", () => {
  const peer = "203.0.113.9";
  // Behind an edge that sets one header: only an address in it is believed.
  assert.equal(
    clientAddress(withHeaders({ "x-real-ip": "198.51.100.7" }), peer, 0, "x-real-ip"),
    "198.51.100.7",
  );
  for (const forged of [
    "not an address",
    "198.51.100.7, 10.0.0.1",
    "",
    "a".repeat(40),
    "198.51.100.7:80",
  ]) {
    assert.equal(
      clientAddress(withHeaders({ "x-real-ip": forged }), peer, 0, "x-real-ip"),
      peer,
      `"${forged}" falls back to the peer, never becomes the client`,
    );
  }
  // X-Forwarded-For means nothing when no proxy is trusted, whatever it holds.
  assert.equal(clientAddress(withHeaders({ "x-forwarded-for": "6.6.6.6" }), peer, 0), peer);
  assert.equal(
    clientAddress(withHeaders({ "x-forwarded-for": "6.6.6.6" }), peer, 0, "x-real-ip"),
    peer,
  );
  // With one trusted proxy the entry that proxy added is used, never one a client wrote to its left.
  assert.equal(
    clientAddress(withHeaders({ "x-forwarded-for": "6.6.6.6, 198.51.100.7" }), peer, 1),
    "198.51.100.7",
  );
  assert.equal(clientAddress(withHeaders({ "x-forwarded-for": "6.6.6.6, junk" }), peer, 1), peer);
});

test("an IPv4 address written as hex inside IPv6 is the same client as the dotted one", () => {
  assert.equal(limiterKey("::ffff:102:304"), "1.2.3.4");
  assert.equal(limiterKey("::ffff:0102:0304"), "1.2.3.4");
  assert.notEqual(limiterKey("::1"), limiterKey("::ffff:102:304"));
});

test("a body nested far deeper than any request is refused with a plain answer, not a crash", async () => {
  assert.equal(nestingOf('{"a":[1,{"b":"[[[["}]}'), 3, "brackets inside strings do not count");
  const deep = `{"draft":{"headroom":${"[".repeat(120_000)}${"]".repeat(120_000)}}}`;
  await assert.rejects(
    readBody(
      new Request("http://pool.test/v1/proposals", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: deep,
      }),
    ),
    /nested too deeply/,
  );
  const fine = await readBody(
    new Request("http://pool.test/v1/proposals", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"a":{"b":[1,2,{"c":3}]}}',
    }),
  );
  assert.deepEqual(fine, { a: { b: [1, 2, { c: 3 }] } });
});
