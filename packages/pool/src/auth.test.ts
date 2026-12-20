import assert from "node:assert/strict";
import { test } from "node:test";
import { READ_TOKENS_PER_REQUEST } from "@motion-carried/core";
import { hashOfSecret, presentedTokens } from "./auth.js";

const token = (kind: "r" | "f", n: number): string =>
  `mc${kind}_${n.toString(16).padStart(16, "0")}_${"ab".repeat(32)}`;
const get = (path: string, authorization?: string): Request =>
  new Request(`http://pool.test${path}`, {
    ...(authorization === undefined ? {} : { headers: { authorization } }),
  });

test("bearer tokens are read from the Authorization header, up to eight, and only well formed ones", () => {
  const a = token("r", 1);
  const b = token("r", 2);
  assert.deepEqual(presentedTokens(get("/x", `Bearer ${a}`), false), [
    { token: a, kind: "bearer" },
  ]);
  assert.deepEqual(presentedTokens(get("/x", `bearer  junk, ${a} ,${b}`), false), [
    { token: a, kind: "bearer" },
    { token: b, kind: "bearer" },
  ]);
  assert.deepEqual(presentedTokens(get("/x", `Basic ${a}`), false), []);
  assert.deepEqual(presentedTokens(get("/x"), false), []);
  const many = Array.from({ length: READ_TOKENS_PER_REQUEST + 1 }, (_, i) => token("r", i));
  assert.equal(
    presentedTokens(get("/x", `Bearer ${many.join(",")}`), false).length,
    READ_TOKENS_PER_REQUEST,
    "a ninth token is never tried",
  );
});

test("a feed token is read from the URL on the feed route only", () => {
  const f = token("f", 3);
  assert.deepEqual(presentedTokens(get(`/x?token=${f}`), true), [{ token: f, kind: "feed" }]);
  assert.deepEqual(presentedTokens(get(`/x?token=${f}`), false), []);
  assert.deepEqual(presentedTokens(get("/x?token=short"), true), []);
});

test("a token's secret is kept as a SHA-256 hash", () => {
  assert.equal(
    hashOfSecret("ab"),
    "fb8e20fc2e4c3f248c60c39bd652f3c1347298bb977b8b4d5903b85055620603",
  );
});
