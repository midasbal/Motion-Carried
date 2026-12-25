import assert from "node:assert/strict";
import { test } from "node:test";
import { InputRefused } from "../refused.js";
import { labelProblem, type PayoutEnv, preparePayout } from "./prepare.js";

test("a label with a control character, a line break, a direction override or too many characters is refused before anything is read", async () => {
  for (const bad of ["a\u0007b", "two\nlines", "gone\u202Eevil", "x".repeat(10_000)]) {
    assert.ok(labelProblem(bad), JSON.stringify(bad.slice(0, 20)));
    await assert.rejects(
      preparePayout({} as PayoutEnv, {
        kind: "smart",
        treasury: "C",
        lines: [],
        creator: "G",
        label: bad,
      }),
      InputRefused,
    );
  }
  assert.equal(labelProblem("Payroll, December"), undefined);
});
