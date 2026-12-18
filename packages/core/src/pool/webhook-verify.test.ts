import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { test } from "node:test";
import { signWebhookBody, verifyWebhookSignature } from "./webhook-verify.js";

test("the signature matches Node's own HMAC for secrets and bodies of every shape", () => {
  const bodies = ["", "{}", '{"a":"é\u2028"}', "x".repeat(10_000)];
  const secrets = [randomBytes(32).toString("hex"), "short", "k".repeat(65), "k".repeat(200)];
  for (const secret of secrets) {
    for (const body of bodies) {
      const ts = 1_800_000_123;
      const expected = `v1=${createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex")}`;
      assert.equal(signWebhookBody(secret, ts, body), expected);
    }
  }
});

test("a delivery is accepted inside the window and refused for every way it can be wrong", () => {
  const secret = randomBytes(32).toString("hex");
  const body = '{"event":{"type":"proposal.ready"}}';
  const ts = 1_800_000_000;
  const headers = {
    "X-MC-Signature": signWebhookBody(secret, ts, body),
    "x-mc-timestamp": String(ts),
  };
  assert.deepEqual(verifyWebhookSignature({ secret, body, headers, now: ts + 299 }), {
    ok: true,
    timestamp: ts,
  });
  const reason = (r: ReturnType<typeof verifyWebhookSignature>): string => (r.ok ? "" : r.reason);
  assert.match(reason(verifyWebhookSignature({ secret, body, headers, now: ts + 301 })), /replay/);
  assert.match(reason(verifyWebhookSignature({ secret, body, headers, now: ts - 301 })), /replay/);
  assert.match(
    reason(verifyWebhookSignature({ secret, body: `${body}\n`, headers, now: ts })),
    /does not match/,
  );
  assert.match(
    reason(verifyWebhookSignature({ secret: `${secret}0`, body, headers, now: ts })),
    /does not match/,
  );
  assert.match(
    reason(verifyWebhookSignature({ secret, body, headers: {}, now: ts })),
    /no signature/,
  );
  assert.match(
    reason(verifyWebhookSignature({ secret, body, signature: headers["X-MC-Signature"], now: ts })),
    /no timestamp/,
  );
  assert.match(
    reason(
      verifyWebhookSignature({ secret, body, signature: "v1=ab", timestamp: "soon", now: ts }),
    ),
    /whole number/,
  );
  assert.match(reason(verifyWebhookSignature({ secret: "", body, headers, now: ts })), /secret/);
  // A signature of the wrong length or with the wrong prefix is a plain mismatch.
  for (const signature of ["", "v1=", "v2=00", "v1=00".repeat(40)]) {
    assert.equal(
      verifyWebhookSignature({ secret, body, signature, timestamp: ts, now: ts }).ok,
      false,
    );
  }
  assert.equal(
    verifyWebhookSignature({ secret, body, headers, now: ts + 3000, toleranceSeconds: 3600 }).ok,
    true,
  );
});
