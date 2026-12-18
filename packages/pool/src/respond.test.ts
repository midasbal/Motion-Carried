import assert from "node:assert/strict";
import { test } from "node:test";
import { limiterKey } from "./respond.js";

test("an IPv6 client is counted by its /64, so rotating inside its range is still one client", () => {
  assert.equal(limiterKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), "2001:db8:1:2::/64");
  assert.equal(limiterKey("2001:db8:1:2:1111:2222:3333:4444"), "2001:db8:1:2::/64");
  assert.equal(limiterKey("2001:db8::1"), "2001:db8:0:0::/64");
  assert.notEqual(limiterKey("2001:db8:1:3::1"), limiterKey("2001:db8:1:2::1"));
  assert.equal(limiterKey("::ffff:10.1.2.3"), "10.1.2.3");
  assert.equal(limiterKey("10.1.2.3"), "10.1.2.3");
  assert.equal(limiterKey("unknown"), "unknown");
});
