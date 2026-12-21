import assert from "node:assert/strict";
import { test } from "node:test";
import type { AuditPack } from "./audit.js";
import { renderAuditVerification, renderStatement } from "./render.js";
import { buildStatement } from "./statement.js";
import type { Movement } from "./types.js";

const T = "GDZST3XVCDTUJ76ZAV2HA72KYQODXXZ5PTMAPZGDHZ6CS7RO7MGG3DBM";
const S = "GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR";

test("the statement reads in words: proven or not first, then each asset, dust and what is not covered", () => {
  const mv = (n: number, delta: bigint, kind: Movement["kind"] = "transfer"): Movement => ({
    id: `${String(n).padStart(19, "0")}-0000000001`,
    source: "effects",
    ledger: 100 + n,
    closedAt: 1_800_000_000,
    txHash: `${String(n).padStart(64, "d")}`,
    asset: "native",
    delta,
    kind,
    counterparty: S,
  });
  const st = buildStatement({
    network: "testnet",
    treasury: T,
    kind: "classic",
    movements: [mv(1, 100_000_000n), mv(2, 1n), mv(3, -30_000_000n)],
    opening: { ledger: 0, balances: {}, kind: "creation" },
    coverage: { fromLedger: 1, throughLedger: 200, gaps: [{ from: 1, to: 2, reason: "test gap" }] },
    chain: [{ asset: "native", balance: "70000001", ledger: 200, source: "test" }],
    builtAt: 0,
  });
  const text = renderStatement(st, "all");
  assert.match(text, /NOT PROVEN/);
  assert.match(text, /dust: 1 incoming transfer/);
  assert.match(text, /\[dust\]/);
  assert.match(text, /Not covered:\n {2}ledgers 1 to 2 \(test gap\)/);
  assert.doesNotMatch(text, /\u2014|\u2013/);
  const last = renderStatement(st, 1);
  assert.match(last, /the last 1 of 3 movements/);
});

test("an account that issues an asset says its PROVEN line leaves that asset out", () => {
  const usd = `USD:${T}`;
  const mv = (n: number, asset: string, delta: bigint): Movement => ({
    id: `${String(n).padStart(19, "0")}-0000000001`,
    source: "effects",
    ledger: 100 + n,
    closedAt: 1_800_000_000,
    txHash: String(n).padStart(64, "e"),
    asset,
    delta,
    kind: "transfer",
    counterparty: S,
  });
  const st = buildStatement({
    network: "testnet",
    treasury: T,
    kind: "classic",
    movements: [mv(1, "native", 100_000_000n), mv(2, usd, -500_000_000n)],
    opening: { ledger: 0, balances: {}, kind: "creation" },
    coverage: { fromLedger: 1, throughLedger: 200, gaps: [] },
    chain: [{ asset: "native", balance: "100000000", ledger: 200, source: "test" }],
    builtAt: 0,
  });
  assert.equal(st.proven, true);
  assert.match(renderStatement(st, "all"), /PROVEN: .*except an asset this account issues/);
  const plain = buildStatement({
    network: "testnet",
    treasury: T,
    kind: "classic",
    movements: [mv(1, "native", 100_000_000n)],
    opening: { ledger: 0, balances: {}, kind: "creation" },
    coverage: { fromLedger: 1, throughLedger: 200, gaps: [] },
    chain: [{ asset: "native", balance: "100000000", ledger: 200, source: "test" }],
    builtAt: 0,
  });
  assert.doesNotMatch(renderStatement(plain, "all"), /except an asset/);
});

test("an audit re-check reads check by check, and text from the pack passes through plain", () => {
  const pack = {
    createdAt: 1_800_000_000,
    statement: { treasury: T, network: "testnet\u202e" },
  } as unknown as AuditPack;
  const text = renderAuditVerification(pack, {
    ok: false,
    checkedAgainstChain: true,
    checks: [
      { id: "a", status: "holds", text: "the digest matches" },
      { id: "b", status: "failed", text: "a total\u001b[31m is wrong" },
      { id: "c", status: "cannot-check", text: "too old" },
    ],
  });
  assert.match(text, /^Audit pack for G.* \(testnet\\u\{202e\}\), made 2027-01-15 08:00 UTC/);
  assert.match(text, /HOLDS {6} the digest matches/);
  assert.match(text, /FAILED {5} a total\\u\{1b\}\[31m is wrong/);
  assert.match(text, /CANNOT CHECK too old/);
  assert.match(text, /Something failed: do not rely on this pack\./);
  assert.match(text, /What no pack can establish:/);
});
