import assert from "node:assert/strict";
import { test } from "node:test";
import { policiesInstalledBy } from "../proposals/screen.js";

test("a treasury read that is not about one proposal installs no policy", () => {
  assert.deepEqual(policiesInstalledBy({ treasury: `C${"A".repeat(55)}`, chunks: [] }), []);
});

test("a read that needs the chunks cannot be given an address alone", () => {
  // @ts-expect-error a reference to a treasury has no chunks to walk
  const refusedByTheCompiler = (): string[] => policiesInstalledBy({ treasury: "C" });
  assert.equal(typeof refusedByTheCompiler, "function");
});
