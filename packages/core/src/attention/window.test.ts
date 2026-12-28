import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

/**
 * The attention list, the authority map and the rent screen read what the chain holds now (ledger
 * entries and the pool's open proposals), never the events or transactions a public RPC keeps for
 * about a week. So they say the same after the window has moved past a treasury's creation, and
 * none of them can say "cannot check" about its history. If one of them starts to read history,
 * this fails, and it has to say what it can no longer check.
 */
const HISTORY =
  /getEvents|getTransactions?\b|scanTreasuryEvents|startLedger|oldestLedger|getHealth/;

test("attention, authority and rent read the chain's current state only, so the RPC's window moving past a creation changes none of them", () => {
  for (const dir of ["attention", "authority", "rent"]) {
    const base = new URL(`../${dir}/`, import.meta.url);
    const files = readdirSync(base).filter((f) => f.endsWith(".js") && !f.endsWith(".test.js"));
    assert.ok(files.length > 0, `${dir} has files`);
    for (const f of files) {
      const source = readFileSync(new URL(f, base), "utf8");
      assert.doesNotMatch(source, HISTORY, `${dir}/${f} reads history`);
    }
  }
});
