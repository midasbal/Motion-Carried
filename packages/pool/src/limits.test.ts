import assert from "node:assert/strict";
import { test } from "node:test";
import { RateLimiter } from "./limits.js";

test("a window allows its limit, says when to retry, and resets", () => {
  let t = 100;
  const r = new RateLimiter(2, 60, () => t);
  assert.deepEqual(r.hit("a"), { ok: true });
  assert.deepEqual(r.hit("a"), { ok: true });
  t = 110;
  assert.deepEqual(r.hit("a"), { ok: false, retryAfter: 50 });
  assert.deepEqual(r.hit("b"), { ok: true });
  t = 160;
  assert.deepEqual(r.hit("a"), { ok: true });
});

test("memory stays bounded: ended windows are swept when the table is full", () => {
  let t = 0;
  const r = new RateLimiter(1, 10, () => t, 3);
  for (const k of ["a", "b", "c"]) r.hit(k);
  t = 20;
  assert.deepEqual(r.hit("d"), { ok: true });
  assert.deepEqual(r.hit("a"), { ok: true });
});
