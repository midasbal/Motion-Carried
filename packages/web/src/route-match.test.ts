import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { findRoute, matchPath, pageKey } from "./route-match.js";

test("a path matches a pattern and yields its parameters", () => {
  assert.deepEqual(matchPath("/treasury/:address", "/treasury/GABC"), { address: "GABC" });
  assert.deepEqual(matchPath("/", "/"), {});
  assert.deepEqual(matchPath("/a/:x/b/:y", "/a/1/b/2"), { x: "1", y: "2" });
});

test("a different length, a different word or an empty parameter does not match", () => {
  assert.equal(matchPath("/proposal/:id", "/proposal"), undefined);
  assert.equal(matchPath("/proposal/:id", "/proposal/"), undefined);
  assert.equal(matchPath("/proposal/:id", "/proposal/a/b"), undefined);
  assert.equal(matchPath("/tokens", "/token"), undefined);
});

test("a parameter is decoded, and a broken escape does not match", () => {
  assert.deepEqual(matchPath("/p/:id", "/p/a%20b"), { id: "a b" });
  assert.equal(matchPath("/p/:id", "/p/%E0%A4%A"), undefined);
});

test("the first route that matches wins", () => {
  const routes = [{ path: "/" }, { path: "/treasury/:address" }, { path: "/tokens" }];
  assert.equal(findRoute(routes, "/tokens")?.route.path, "/tokens");
  assert.deepEqual(findRoute(routes, "/treasury/C1")?.params, { address: "C1" });
  assert.equal(findRoute(routes, "/nowhere"), undefined);
});

test("a page is remounted when the address in the URL changes, and not otherwise", () => {
  const route = { path: "/propose/:address" };
  assert.equal(pageKey(route, { address: "C1" }), pageKey(route, { address: "C1" }));
  assert.notEqual(pageKey(route, { address: "C1" }), pageKey(route, { address: "C2" }));
  assert.notEqual(
    pageKey(route, { address: "C1" }),
    pageKey({ path: "/govern/:address" }, { address: "C1" }),
  );
});

test("the app mounts every page under that key", () => {
  const app = readFileSync(new URL("../../src/app.tsx", import.meta.url), "utf8");
  assert.match(app, /key=\{pageKey\(route, found\.params\)\}/);
});
