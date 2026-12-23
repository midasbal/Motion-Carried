import assert from "node:assert/strict";
import { test } from "node:test";
import { policiesInstalledBy } from "../proposals/screen.js";
import { treasuryRef } from "./read.js";

test("the treasury read that attention makes has no chunks and still reads: no policy is installed by it", () => {
  const smart = treasuryRef(`C${"A".repeat(55)}`);
  assert.equal(smart.kind, "smart");
  assert.deepEqual(policiesInstalledBy(smart), []);
  // The audit pack's reading of a treasury names only its kind and address.
  assert.deepEqual(
    policiesInstalledBy({ kind: "smart", treasury: `C${"A".repeat(55)}` } as never),
    [],
  );
  assert.equal(treasuryRef(`G${"A".repeat(55)}`).kind, "classic");
});
