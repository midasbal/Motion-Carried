import assert from "node:assert/strict";
import { test } from "node:test";
import { startupWarnings } from "./startup-warnings.js";

test("a pool on one machine says nothing; a hosted pool without the proxy and salt settings says so", () => {
  assert.deepEqual(startupWarnings({}), []);
  const hosted = startupWarnings({ PORT: "8080" });
  assert.equal(hosted.length, 2);
  assert.match(hosted[0] ?? "", /POOL_TRUSTED_HOPS/);
  assert.match(hosted[1] ?? "", /POOL_REGISTRANT_SALT/);
  assert.deepEqual(
    startupWarnings({ PORT: "8080", POOL_TRUSTED_HOPS: "1", POOL_REGISTRANT_SALT: "x".repeat(32) }),
    [],
  );
  assert.equal(
    startupWarnings({ DATABASE_URL: "postgres://x", POOL_CLIENT_IP_HEADER: "x-real-ip" }).length,
    1,
    "a client address header also answers the proxy warning",
  );
  assert.equal(startupWarnings({ PORT: "8080", POOL_TRUSTED_HOPS: "0" }).length, 2);
});
