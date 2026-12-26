import assert from "node:assert/strict";
import { test } from "node:test";
import { Account, Keypair, MuxedAccount, StrKey } from "@stellar/stellar-sdk";
import { PayoutRefused } from "../accounts/payout.js";
import {
  classicOperationsOf,
  composeClassicPayout,
  planClassicChunks,
  smartPayoutOf,
  totalsOf,
} from "./compose.js";
import {
  assertPlainText,
  formatAmount,
  parseAmount,
  parseAsset,
  parseMemo,
  parsePayeeArgs,
  parsePayeeCsv,
  splitCsvLine,
} from "./list.js";
import { payeeLinesOf, proposalPayments } from "./payments.js";

const G = (): string => Keypair.random().publicKey();
const C = (): string => StrKey.encodeContract(Keypair.random().rawPublicKey());
const classic = { kind: "classic" } as const;
const smart = { kind: "smart" } as const;

test("amounts are exact decimals: no rounding, no signs, no exponents, at most seven places", () => {
  assert.equal(parseAmount("12.5"), 125_000_000n);
  assert.equal(parseAmount("0.0000001"), 1n);
  assert.equal(formatAmount(125_000_000n), "12.5");
  assert.equal(formatAmount(1n), "0.0000001");
  for (const bad of [
    "",
    "1,5",
    "-1",
    "+1",
    "1e3",
    "0",
    "0.0",
    "1.12345678",
    ".5",
    "5.",
    "1 000",
    "0x10",
  ]) {
    assert.throws(() => parseAmount(bad), Error, bad);
  }
  assert.throws(() => parseAmount("1.12345678"), /never rounded/);
});

test("assets and memos are read strictly", () => {
  const issuer = G();
  assert.deepEqual(parseAsset("xlm"), { kind: "native" });
  assert.deepEqual(parseAsset(`USDC:${issuer}`), { kind: "issued", code: "USDC", issuer });
  const c = C();
  assert.deepEqual(parseAsset(c), { kind: "contract", contract: c });
  assert.throws(() => parseAsset("USDC"), /not an asset/);
  assert.throws(() => parseAsset(`TOOLONGASSETCODE:${issuer}`), /not an asset/);
  assert.deepEqual(parseMemo("invoice 7"), { type: "text", value: "invoice 7" });
  assert.deepEqual(parseMemo("id:42"), { type: "id", value: "42" });
  assert.throws(() => parseMemo("id:-1"), /memo id/);
  assert.throws(() => parseMemo("id:18446744073709551616"), /memo id/);
  assert.throws(() => parseMemo("x".repeat(29)), /28 bytes/);
  assert.throws(() => parseMemo("hash:abc"), /64 hexadecimal/);
  assert.throws(() => parseMemo("a\u202eb"), /direction/);
});

test("CSV: header, quotes, comments and columns are read; every error names its line", () => {
  const a = G();
  const b = G();
  const issuer = G();
  const text = `\uFEFFaddress,amount,asset,memo\r\n# a comment\r\n${a},12.5,,"pay, ""May"""\r\n\r\n${b},3,USDC:${issuer},id:7\r\n`;
  const r = parsePayeeCsv(text, classic);
  assert.deepEqual(r.errors, []);
  assert.equal(r.lines.length, 2);
  assert.deepEqual(r.lines[0], {
    line: 3,
    to: a,
    amount: "12.5",
    asset: { kind: "native" },
    memo: { type: "text", value: 'pay, "May"' },
  });
  assert.equal(r.lines[1]?.line, 5);
  assert.equal(r.lines[1]?.memo?.type, "id");
  const noHeader = parsePayeeCsv(`${a},1\n${b},2`, classic);
  assert.equal(noHeader.lines.length, 2);
  const reordered = parsePayeeCsv(`amount,address\n4,${a}`, classic);
  assert.equal(reordered.lines[0]?.amount, "4");
});

test("CSV errors: bad address, amount, asset, memo, column count, kind-specific rules", () => {
  const a = G();
  const c = C();
  const text = [
    `${a},1`,
    "NOTANADDRESS,1",
    `${a},1.123456789`,
    `${a},-3`,
    `${a},5,NOPE`,
    `${a},5,,${"m".repeat(40)}`,
    `${a},5,,,extra`,
    `${c},5`,
    `${a},`,
  ].join("\n");
  const r = parsePayeeCsv(text, classic);
  const msgs = r.errors.map((e) => e.message);
  assert.equal(r.lines.length, 1);
  assert.ok(msgs.some((m) => m.startsWith("Line 2:") && /not a valid G or M address/.test(m)));
  assert.ok(msgs.some((m) => m.startsWith("Line 3:") && /never rounded/.test(m)));
  assert.ok(msgs.some((m) => m.startsWith("Line 4:") && /not an amount/.test(m)));
  assert.ok(msgs.some((m) => m.startsWith("Line 5:") && /not an asset/.test(m)));
  assert.ok(msgs.some((m) => m.startsWith("Line 6:") && /28 bytes/.test(m)));
  assert.ok(msgs.some((m) => m.startsWith("Line 7:") && /columns/.test(m)));
  assert.ok(msgs.some((m) => m.startsWith("Line 8:") && /contract address/.test(m)));
  assert.ok(msgs.some((m) => m.startsWith("Line 9:") && /no amount/.test(m)));
  const s = parsePayeeCsv(`${c},5\n${a},5,,note`, smart);
  assert.equal(s.lines.length, 1);
  assert.match(s.errors[0]?.message ?? "", /Line 2: .*no memo/);
  assert.equal(parsePayeeCsv("", classic).errors[0]?.message, "The list has no payments.");
  assert.throws(() => splitCsvLine('a,"b'), /not closed/);
});

test("duplicates are flagged as warnings with both line numbers; different memos are not duplicates", () => {
  const a = G();
  const r = parsePayeeCsv(`${a},1\n${a},2\n${a},3,,id:1\n${a},4,,id:1`, classic);
  assert.deepEqual(r.errors, []);
  assert.equal(r.warnings.length, 2);
  assert.match(r.warnings[0]?.message ?? "", /Line 2: .*line 1/);
  assert.match(r.warnings[1]?.message ?? "", /Line 4: .*line 3/);
});

test("command-line entries: ADDRESS:AMOUNT and the comma form; positions count from 1", () => {
  const a = G();
  const b = G();
  const r = parsePayeeArgs([`${a}:10`, `${b},2.5,XLM,hello`, "bad:1"], classic);
  assert.equal(r.lines.length, 2);
  assert.equal(r.lines[1]?.memo?.value, "hello");
  assert.match(r.errors[0]?.message ?? "", /^Payee 3: /);
});

test("classic chunks group by memo and cut at 100 operations; totals are per asset", () => {
  const issuer = G();
  const lines = parsePayeeCsv(
    [
      ...Array.from({ length: 120 }, () => `${G()},1`),
      `${G()},2,,id:9`,
      `${G()},3,USDC:${issuer},id:9`,
      `${G()},4,USDC:${issuer}`,
    ].join("\n"),
    classic,
  ).lines;
  const plan = planClassicChunks(lines);
  assert.deepEqual(
    plan.map((p) => [p.lines.length, p.memo?.value ?? null]),
    [
      [100, null],
      [21, null],
      [2, "9"],
    ],
  );
  const totals = totalsOf(lines);
  assert.equal(totals[0]?.text, "122 XLM");
  assert.equal(totals[1]?.text.startsWith("7 USDC"), true);
  assert.equal(totals[0]?.count, 121);
});

test("a composed classic proposal carries each group's memo, per-line assets and account creation", () => {
  const issuer = G();
  const treasury = G();
  const fresh = G();
  const lines = parsePayeeCsv(`${fresh},5\n${G()},3,USDC:${issuer},id:9`, classic).lines;
  const { proposal, plan } = composeClassicPayout({
    account: treasury,
    creator: treasury,
    accountSequence: "10",
    lines,
    create: new Set([fresh]),
    networkPassphrase: "Test SDF Network ; September 2015",
    network: "testnet",
    now: 1_800_000_000,
  });
  assert.equal(plan.length, 2);
  assert.equal(proposal.chunks.length, 2);
  const pays = proposalPayments(proposal);
  assert.equal(pays[0]?.createsAccount, true);
  assert.equal(pays[0]?.units, 50_000_000n);
  assert.equal(pays[1]?.asset.kind, "issued");
  assert.equal(pays[1]?.memo?.value, "9");
  const again = payeeLinesOf(proposal);
  assert.equal(again[1]?.amount, "3");
  assert.equal(again[1]?.memo?.type, "id");
  const muxed = new MuxedAccount(new Account(G(), "0"), "5").accountId();
  const muxedLines = parsePayeeCsv(`${muxed},9`, classic).lines;
  assert.throws(
    () => classicOperationsOf(muxedLines, new Set([muxed])),
    /only be created at a G address/,
  );
});

test("a smart payout moves one token: a mixed list is refused with the way out, a single asset becomes token units", () => {
  const issuer = G();
  const mixed = parsePayeeCsv(`${G()},2\n${G()},3,USD:${issuer}`, smart);
  assert.throws(
    () => smartPayoutOf(mixed.lines, "Test SDF Network ; September 2015"),
    (e: Error) =>
      e instanceof PayoutRefused && /moves one token/.test(e.message) && /own list/.test(e.message),
  );
  const one = parsePayeeCsv(`${G()},2.5\n${G()},3`, smart);
  const out = smartPayoutOf(one.lines, "Test SDF Network ; September 2015");
  assert.deepEqual(
    out.lines.map((l) => l.amount),
    [25_000_000n, 30_000_000n],
  );
  assert.match(out.token, /^C[A-Z2-7]{55}$/);
  const token = C();
  const custom = parsePayeeCsv(`${G()},1.5`, {
    kind: "smart",
    defaultAsset: { kind: "contract", contract: token },
  });
  assert.equal(
    smartPayoutOf(custom.lines, "Test SDF Network ; September 2015", 2).lines[0]?.amount,
    150n,
  );
  assert.equal(smartPayoutOf(custom.lines, "Test SDF Network ; September 2015", 2).token, token);
});

test("strict CSV: text after a closing quote, hidden characters, trimmed memos and the size cap", () => {
  assert.throws(() => splitCsvLine('"abc"def,1'), /after a closing quote/);
  assert.deepEqual(splitCsvLine('"a,b",1'), ["a,b", "1"]);
  const to = G();
  // A memo keeps its spaces exactly; nothing is trimmed silently.
  const kept = parsePayeeCsv(`${to},1,XLM, hello `, classic);
  assert.equal(kept.errors.length, 0);
  assert.deepEqual(kept.lines[0]?.memo, { type: "text", value: " hello " });
  // Zero width and control characters are refused in every cell.
  for (const cell of [`${to}\u200b`, "1\u202e", "x\u0007y"]) {
    const bad = parsePayeeCsv(
      `${cell === `${to}\u200b` ? cell : to},${cell.startsWith("1") ? cell : "1"},XLM,${cell.startsWith("x") ? cell : ""}`,
      classic,
    );
    assert.equal(bad.errors.length > 0, true, JSON.stringify(cell));
  }
  assert.match(
    parsePayeeCsv(`${to},1,XLM,a\u200bb`, classic).errors[0]?.message ?? "",
    /hidden or control|invisible/,
  );
  const big = parsePayeeCsv(`${to},1\n`.repeat(10_001), classic);
  assert.equal(big.lines.length, 0);
  assert.match(big.errors[0]?.message ?? "", /At most 10000 lines/);
});

test("the input check refuses the characters the display filter escapes, the tag block and the fillers included", () => {
  const to = G();
  for (const ch of ["\u{e0041}", "\u2800", "\u3164", "\u1160", "\u034f", "\ufe00", "\u200b"]) {
    assert.throws(
      () => assertPlainText(`Ana${ch}`, "The name"),
      /hidden or control/,
      JSON.stringify(ch),
    );
    assert.ok(parsePayeeCsv(`${to},1,XLM,pay${ch}`, classic).errors.length > 0, JSON.stringify(ch));
  }
  assertPlainText("Ana, design 👨\u200d👩\u200d👧", "The name");
});

test("command-line entries continue the numbering of a file, so no two lines share a number", () => {
  const a = G();
  const b = G();
  const file = parsePayeeCsv(`# comment\n\n${a},1\n`, classic);
  assert.equal(file.lines[0]?.line, 3);
  const args = parsePayeeArgs([`${b}:2`], { ...classic, firstLine: 4 });
  assert.equal(args.lines[0]?.line, 4);
});

test("a classic amount above the signed 64 bit range is refused on its own line, a smart one is not, and the largest that fits is kept", () => {
  const a = G();
  const over = "922337203685.4775808";
  const top = "922337203685.4775807";
  const r = parsePayeeCsv(`${a},${top}\n${a},${over}\n${a},1`, classic);
  assert.deepEqual(
    r.lines.map((l) => l.line),
    [1, 3],
  );
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0]?.message ?? "", /^Line 2: .*more than one classic payment can carry/);
  const s = parsePayeeCsv(`${C()},${over}`, smart);
  assert.equal(s.errors.length, 0);
});

test("an amount no token could hold is refused with a sentence, not an overflow later", () => {
  assert.throws(
    () => parseAmount("99999999999999999999999999999999999999999999"),
    /more than any token amount can be/,
  );
  assert.equal(parseAmount("1000000000000"), 10_000_000_000_000_000_000n);
});
