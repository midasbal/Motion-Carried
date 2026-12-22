import assert from "node:assert/strict";
import { test } from "node:test";
import type { AuditPack } from "./audit.js";
import { statementCsv } from "./csv.js";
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

const unknownOpening = (over: Partial<Parameters<typeof buildStatement>[0]> = {}) => {
  const mv = (n: number, delta: bigint): Movement => ({
    id: `${String(n).padStart(19, "0")}-0000000001`,
    source: "effects",
    ledger: 5000 + n,
    closedAt: 1_800_000_000,
    txHash: String(n).padStart(64, "f"),
    asset: "native",
    delta,
    kind: "transfer",
    counterparty: S,
  });
  return buildStatement({
    network: "mainnet",
    treasury: T,
    kind: "classic",
    movements: [mv(1, 100_000_000n), mv(2, 50_000_000n)],
    opening: { ledger: 0, balances: {}, kind: "unknown" },
    coverage: {
      fromLedger: 1,
      throughLedger: 6000,
      gaps: [{ from: 1, to: 4999, reason: "this account is older than the history Horizon keeps" }],
    },
    chain: [{ asset: "native", balance: "7000000000", ledger: 6000, source: "test" }],
    builtAt: 0,
    notes: ["Movements were read from the chain directly."],
    ...over,
  });
};

test("books with an unknown opening are never a mismatch: the verdict says the history is incomplete", () => {
  const st = unknownOpening();
  const xlm = st.assets[0];
  assert.equal(xlm?.proof.status, "unproven");
  assert.match(xlm?.proof.text ?? "", /cannot be proved because the history is incomplete/);
  assert.doesNotMatch(renderStatement(st, "all"), /MISMATCH/);
  // Even when the numbers happen to agree, an unknown opening proves nothing.
  const agree = unknownOpening({
    chain: [{ asset: "native", balance: "150000000", ledger: 6000, source: "test" }],
  });
  assert.equal(agree.assets[0]?.proof.status, "unproven");
  assert.equal(agree.proven, false);
});

test("a mismatch is said only for books whose opening is known and whose sum truly differs", () => {
  const st = unknownOpening({
    opening: { ledger: 0, balances: {}, kind: "creation" },
    coverage: { fromLedger: 1, throughLedger: 6000, gaps: [] },
  });
  assert.equal(st.assets[0]?.proof.status, "mismatch");
  assert.match(renderStatement(st, "all"), /proof MISMATCH/);
});

test("an unknown opening is printed as unknown, never as 0, and the running figure is not called a balance", () => {
  const text = renderStatement(unknownOpening(), "all");
  assert.match(text, /opening unknown {3}received/);
  assert.match(text, /closing unknown \(the movements read add up to 15\)/);
  assert.doesNotMatch(text, /opening 0/);
  assert.match(text, /read so far 10\b/);
  assert.doesNotMatch(text, /balance \d/);
  assert.match(text, /Opening: not known, so nothing can be proved without a checkpoint\./);
});

test("the coverage line and the not-covered lines never contradict each other, and a gap or note is told once", () => {
  const text = renderStatement(unknownOpening(), "all");
  assert.match(text, /Coverage: ledgers 5000 to 6000\./);
  assert.match(text, /Not covered:\n {2}ledgers 1 to 4999 \(/);
  assert.equal(text.match(/ledgers 1 to 4999/g)?.length, 1, "the gap is in one place");
  const notes = text.split("Notes:\n")[1] ?? "";
  assert.doesNotMatch(notes, /Not covered/);
  const twice = renderStatement(unknownOpening({ notes: ["Said once.", "Said once."] }), "all");
  assert.equal(twice.match(/Said once\./g)?.length, 1);
});

test("tokens sent to their own issuer are burned, and the sentence has no stray space", () => {
  const usd = `USD:${T}`;
  const mv = (n: number, delta: bigint): Movement => ({
    id: `${String(n).padStart(19, "0")}-0000000001`,
    source: "effects",
    ledger: 100 + n,
    closedAt: 1_800_000_000,
    txHash: String(n).padStart(64, "a"),
    asset: usd,
    delta,
    kind: "transfer",
    counterparty: S,
  });
  const issuerOf = (delta: bigint) =>
    buildStatement({
      network: "mainnet",
      treasury: T,
      kind: "classic",
      movements: [mv(1, delta)],
      opening: { ledger: 0, balances: {}, kind: "creation" },
      coverage: { fromLedger: 1, throughLedger: 200, gaps: [] },
      chain: [],
      builtAt: 0,
    }).assets[0]?.proof.text ?? "";
  const back = issuerOf(50_000_000n);
  assert.match(back, /sent to the issuer, which burns it \(removes it from circulation\)/);
  assert.doesNotMatch(back, /still in circulation/);
  const out = issuerOf(-50_000_000n);
  assert.match(out, /issued and still in circulation/);
  for (const text of [back, out, issuerOf(0n)]) assert.doesNotMatch(text, /\s{2,}/);
});

test("approvers are named as the proposal page names them: a short address, a passkey and its check", () => {
  const key = "GDXQ7EDWJ5SB2LGAZWTBXJQBMDDAFRYOZVAKZCPVIF2L5C2DCCT4G5RC";
  const base = unknownOpening({
    opening: { ledger: 0, balances: {}, kind: "creation" },
    coverage: { fromLedger: 1, throughLedger: 6000, gaps: [] },
    chain: [{ asset: "native", balance: "150000000", ledger: 6000, source: "test" }],
  });
  const approvers = [
    { signer: key, kind: "key", weight: 1 },
    { signer: "passkey:0123456789abcdef", kind: "passkey", label: "passkey 7d05956d" },
  ];
  const line = base.assets[0]?.lines[0];
  assert.ok(line);
  const st = {
    ...base,
    assets: base.assets.map((a, i) =>
      i === 0 ? { ...a, lines: [{ ...line, approvers }, ...a.lines.slice(1)] } : a,
    ),
  };
  const text = renderStatement(st, "all");
  assert.match(text, /approved by GDXQ7E\.\.\.G5RC \(weight 1\), passkey 7d05956d\n/);
  assert.doesNotMatch(text, /passke\.\.\./);
  const csv = statementCsv(st);
  const header = csv.split("\n")[0] ?? "";
  assert.ok(header.includes("approvers,approvers_raw,note"));
  const row = csv.split("\n")[1] ?? "";
  assert.ok(row.includes("GDXQ7E...G5RC; passkey 7d05956d"), row);
  assert.ok(
    row.includes(`${key} passkey:0123456789abcdef`),
    "the raw form stays in its own column",
  );
  // Without a label a passkey is never cut mid-word.
  const bare = renderStatement(
    {
      ...st,
      assets: st.assets.map((a, i) =>
        i === 0
          ? {
              ...a,
              lines: [
                { ...line, approvers: [{ signer: "passkey:0123456789abcdef", kind: "passkey" }] },
                ...a.lines.slice(1),
              ],
            }
          : a,
      ),
    },
    "all",
  );
  assert.match(bare, /approved by passkey \(credential 0123456789abcdef\)/);
});
