import assert from "node:assert/strict";
import { test } from "node:test";
import { Account, Asset, Keypair, MuxedAccount, StrKey } from "@stellar/stellar-sdk";
import { short } from "../format.js";
import { checkPayees, lookalike, poisoningAttempts } from "./book.js";
import {
  type AccountFact,
  BASE_RESERVE,
  type ChainFacts,
  type TrustFact,
  trustKey,
} from "./facts.js";
import { type PayeeLine, parsePayeeCsv } from "./list.js";
import { ADVISORY, evaluatePreflight, MIN_NEW_ACCOUNT, renderPreflight } from "./preflight.js";

const PASS = "Test SDF Network ; September 2015";
const G = (): string => Keypair.random().publicKey();
const C = (): string => StrKey.encodeContract(Keypair.random().rawPublicKey());
const XLM = 10_000_000n;
const treasury = G();
const issuer = G();
const USD = { kind: "issued", code: "USD", issuer } as const;

const account = (balance = 100n * XLM, extra: Partial<AccountFact> = {}): AccountFact => ({
  balance,
  sellingLiabilities: 0n,
  buyingLiabilities: 0n,
  numSubEntries: 0,
  numSponsoring: 0,
  numSponsored: 0,
  flags: 0,
  ...extra,
});
const line = (
  to: string,
  amount: string,
  asset: PayeeLine["asset"] = { kind: "native" },
  extra: Partial<PayeeLine> = {},
  n = 1,
): PayeeLine => ({
  line: n,
  to,
  amount,
  asset,
  ...extra,
});

function facts(p: {
  accounts?: [string, AccountFact | null][];
  trust?: [string, TrustFact | null][];
  memo?: string[];
  contracts?: [string, boolean][];
  balances?: [string, bigint][];
  contractBalances?: [string, { authorized: boolean } | null][];
  decimals?: [string, number][];
  wraps?: [string, PayeeLine["asset"]][];
}): ChainFacts {
  return {
    ledger: 100,
    accounts: new Map(p.accounts ?? []),
    trust: new Map(p.trust ?? []),
    memoRequired: new Set(p.memo ?? []),
    contracts: new Map(p.contracts ?? []),
    tokenAssets: new Map(p.wraps ?? []),
    contractBalances: new Map(p.contractBalances ?? []),
    tokenBalances: new Map(p.balances ?? []),
    decimals: new Map(p.decimals ?? []),
  };
}
const line0 = { authorized: 1, maintain: 2 };
const trust = (flags: number, balance = 0n, limit = 1000n * XLM): TrustFact => ({
  balance,
  limit,
  buyingLiabilities: 0n,
  sellingLiabilities: 0n,
  flags,
});
const base = { kind: "classic" as const, treasury, networkPassphrase: PASS };
const codes = (r: ReturnType<typeof evaluatePreflight>, i: number): string[] =>
  (r.lines[i]?.findings ?? []).map((f) => f.code);

test("classic: a missing account fails, unless creation is allowed and the amount covers two reserves", () => {
  const d = G();
  const f = facts({
    accounts: [
      [treasury, account()],
      [d, null],
    ],
  });
  const refuse = evaluatePreflight({ ...base, lines: [line(d, "5")] }, f);
  assert.deepEqual(codes(refuse, 0), ["no-account"]);
  assert.match(refuse.lines[0]?.findings[0]?.message ?? "", /op_no_destination/);
  assert.equal(refuse.ok, false);
  const small = evaluatePreflight({ ...base, allowCreate: true, lines: [line(d, "0.5")] }, f);
  assert.deepEqual(codes(small, 0), ["below-minimum"]);
  assert.match(small.lines[0]?.findings[0]?.message ?? "", /op_low_reserve/);
  const make = evaluatePreflight({ ...base, allowCreate: true, lines: [line(d, "1")] }, f);
  assert.equal(make.ok, true);
  assert.equal(make.lines[0]?.creates, true);
  assert.ok(make.create.has(d));
  assert.equal(MIN_NEW_ACCOUNT, 10_000_000n);
  const m = new MuxedAccount(new Account(d, "0"), "3").accountId();
  const mux = evaluatePreflight({ ...base, allowCreate: true, lines: [line(m, "5")] }, f);
  assert.deepEqual(codes(mux, 0).slice(0, 1), ["no-account"]);
});

test("an issued asset: no account, no trustline, not authorized, maintain-only, line full, issuer", () => {
  const noAcct = G();
  const noLine = G();
  const unauth = G();
  const maintain = G();
  const full = G();
  const ok = G();
  const f = facts({
    accounts: [
      [treasury, account()],
      [noAcct, null],
      [noLine, account()],
      [unauth, account()],
      [maintain, account()],
      [full, account()],
      [ok, account()],
      [issuer, account()],
    ],
    trust: [
      [trustKey(treasury, USD), trust(line0.authorized, 500n * XLM)],
      [trustKey(unauth, USD), trust(0)],
      [trustKey(maintain, USD), trust(line0.maintain)],
      [trustKey(full, USD), trust(line0.authorized, 9n * XLM, 10n * XLM)],
      [trustKey(ok, USD), trust(line0.authorized)],
    ],
  });
  const r = evaluatePreflight(
    {
      ...base,
      lines: [noAcct, noLine, unauth, maintain, full, ok, issuer].map((a, i) =>
        line(a, "5", USD, {}, i + 1),
      ),
    },
    f,
  );
  assert.deepEqual(codes(r, 0), ["no-account"]);
  assert.deepEqual(codes(r, 1), ["no-trustline"]);
  assert.deepEqual(codes(r, 2), ["not-authorized"]);
  assert.match(r.lines[2]?.findings[0]?.message ?? "", /never approved, or it has been frozen/);
  assert.match(r.lines[3]?.findings[0]?.message ?? "", /maintain liabilities only/);
  assert.deepEqual(codes(r, 4), ["line-full"]);
  assert.deepEqual(codes(r, 5), []);
  assert.deepEqual(codes(r, 6), ["to-issuer"]);
  assert.equal(r.lines[6]?.status, "warning");
  assert.equal(r.failures, 5);
});

test("memo-required: blocked without a memo, accepted with one or with a muxed address", () => {
  const d = G();
  const f = facts({
    accounts: [
      [treasury, account()],
      [d, account()],
    ],
    memo: [d],
  });
  const without = evaluatePreflight({ ...base, lines: [line(d, "1")] }, f);
  assert.deepEqual(codes(without, 0), ["memo-required"]);
  assert.match(
    without.lines[0]?.findings[0]?.message ?? "",
    /accept the payment without one \(seen\)/,
  );
  const withMemo = evaluatePreflight(
    { ...base, lines: [line(d, "1", { kind: "native" }, { memo: { type: "id", value: "7" } })] },
    f,
  );
  assert.equal(withMemo.ok, true);
  const mux = new MuxedAccount(new Account(d, "0"), "7").accountId();
  const viaMux = evaluatePreflight({ ...base, lines: [line(mux, "1")] }, f);
  assert.equal(viaMux.ok, true);
  assert.deepEqual(codes(viaMux, 0), ["muxed"]);
  const smart = evaluatePreflight({ ...base, kind: "smart", lines: [line(d, "1")] }, f);
  assert.match(
    smart.lines[0]?.findings.find((x) => x.code === "memo-required")?.message ?? "",
    /muxed M address instead/,
  );
});

test("treasury funds: reserve, selling liabilities and fees for classic; balance and limit for smart", () => {
  const d = G();
  const f = facts({
    accounts: [
      [treasury, account(10n * XLM, { numSubEntries: 3, sellingLiabilities: XLM })],
      [d, account()],
    ],
  });
  // spendable = 10 - (2+3)*0.5 - 1 - fee = 6.4999
  const r = evaluatePreflight({ ...base, lines: [line(d, "6.5")] }, f);
  assert.equal(r.treasury[0]?.code, "treasury-short");
  assert.match(r.treasury[0]?.message ?? "", /op_underfunded/);
  const fine = evaluatePreflight({ ...base, lines: [line(d, "6.4")] }, f);
  assert.equal(fine.ok, true);
  const noLine = evaluatePreflight(
    { ...base, lines: [line(d, "1", USD)] },
    facts({
      accounts: [
        [treasury, account()],
        [d, account()],
        [issuer, account()],
      ],
      trust: [[trustKey(d, USD), trust(1)]],
    }),
  );
  assert.equal(
    noLine.treasury.some((x) => x.code === "treasury-no-trustline"),
    true,
  );
  const sponsored = evaluatePreflight(
    { ...base, lines: [line(d, "99.9")] },
    facts({
      accounts: [
        [treasury, account(100n * XLM, { numSponsored: 2 })],
        [d, account()],
      ],
    }),
  );
  assert.equal(sponsored.ok, true);
  const missing = evaluatePreflight(
    { ...base, lines: [line(d, "1")] },
    facts({
      accounts: [
        [treasury, null],
        [d, account()],
      ],
    }),
  );
  assert.equal(missing.treasury[0]?.code, "treasury-missing");
});

test("smart: a missing contract, an unauthorized contract holder, a missing account paid in XLM, balance and limit", () => {
  const sacNative = Asset.native().contractId(PASS);
  const gone = C();
  const real = C();
  const nu = G();
  const authedHolder = C();
  const f = facts({
    accounts: [
      [nu, null],
      [issuer, account(100n * XLM, { flags: 1 })],
    ],
    contracts: [
      [gone, false],
      [real, true],
      [authedHolder, true],
    ],
    contractBalances: [[`${authedHolder}|${sacNative}`, { authorized: true }]],
    balances: [[sacNative, 3n * XLM]],
  });
  const r = evaluatePreflight(
    {
      ...base,
      kind: "smart",
      lines: [
        line(gone, "1", { kind: "native" }, {}, 1),
        line(real, "1", { kind: "native" }, {}, 2),
        line(nu, "2", { kind: "native" }, {}, 3),
        line(nu, "0.5", { kind: "native" }, {}, 4),
      ],
    },
    f,
  );
  assert.deepEqual(codes(r, 0), ["no-contract"]);
  assert.match(r.lines[0]?.findings[0]?.message ?? "", /credit an address nothing controls/);
  assert.equal(codes(r, 1).length, 0);
  assert.deepEqual(codes(r, 2), ["creates-account"]);
  assert.deepEqual(codes(r, 3), ["below-minimum"]);
  assert.equal(
    r.treasury.some((x) => x.severity === "fail"),
    true,
  ); // 3.5 XLM against 3
});

test("smart: the spending limit headroom is applied to the payout total", () => {
  const d = G();
  const token = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
  const f = facts({
    accounts: [[d, account()]],
    balances: [[token, 1000n * XLM]],
    decimals: [[token, 7]],
  });
  const headroom = {
    limit: 100n * XLM,
    periodLedgers: 17280,
    spent: 90n * XLM,
    remaining: 10n * XLM,
    ledger: 100,
    releases: [],
    source: "policy-history" as const,
  };
  const r = evaluatePreflight(
    {
      ...base,
      kind: "smart",
      lines: [line(d, "20", { kind: "contract", contract: token })],
      smart: { headroom: { headroom, token } },
    },
    f,
  );
  assert.equal(r.treasury.find((x) => x.code === "over-limit")?.severity, "fail");
});

test("payees: first-time payees are information; a look-alike of a known payee is critical, not a refusal", () => {
  const known = G();
  // Real look-alikes (the same first five and last four characters) cannot be searched for, so the window is narrowed to find one.
  const window = { head: 2, tail: 2 };
  let impostor = G();
  while (!lookalike(known, impostor, window.head, window.tail)) impostor = G();
  assert.equal(lookalike(known, known), false);
  assert.equal(lookalike(known, G()), false);
  assert.equal(lookalike(known, impostor), false, "the real window is stricter");
  let other = G();
  while (
    lookalike(known, other, window.head, window.tail) ||
    lookalike(impostor, other, window.head, window.tail)
  )
    other = G();
  const nl = (to: string, n: number): PayeeLine => line(to, "1", { kind: "native" }, {}, n);
  const findings = checkPayees(
    [nl(impostor, 1), nl(known, 2), nl(other, 3)],
    [{ address: known, source: "chain" }],
    window,
  );
  const mine = findings.filter((x) => x.line !== 3 || x.code === "first-payment");
  assert.deepEqual(
    mine.filter((x) => x.line === 1).map((x) => [x.code, x.severity]),
    [
      ["first-payment", "info"],
      ["lookalike", "critical"],
    ],
  );
  assert.equal(
    findings.some((x) => x.line === 2 && x.code !== "lookalike-in-list"),
    false,
    "a known payee is not a first payment",
  );
  assert.match(findings.find((x) => x.code === "lookalike")?.message ?? "", new RegExp(known));
  const two = checkPayees([nl(known, 1), nl(impostor, 2)], [], window);
  assert.equal(
    two.some((x) => x.code === "lookalike-in-list"),
    true,
  );
  const r = evaluatePreflight(
    {
      ...base,
      lines: [line(impostor, "1")],
      known: [{ address: known, source: "book" }],
      lookalike: window,
    },
    facts({
      accounts: [
        [treasury, account()],
        [impostor, account()],
      ],
    }),
  );
  assert.equal(r.ok, true);
  assert.equal(r.needsConfirmation, true);
});

test("a recipient that loses funds is refused on the smart path; a list parses into the same checks", () => {
  const batch = C();
  const r = evaluatePreflight(
    { ...base, kind: "smart", lines: [line(batch, "1")], smart: { batchContracts: [batch] } },
    facts({ contracts: [[batch, true]] }),
  );
  assert.equal(
    r.lines[0]?.findings.some((x) => x.code === "refused-destination"),
    true,
  );
  assert.equal(BASE_RESERVE, 5_000_000n);
  assert.equal(parsePayeeCsv(`${G()},1`, { kind: "classic" }).lines.length, 1);
});

test("a createAccount whose destination exists by now is blocked, with what the network does", () => {
  const d = G();
  const f = facts({
    accounts: [
      [treasury, account()],
      [d, account()],
    ],
  });
  const r = evaluatePreflight({ ...base, createsAccounts: new Set([d]), lines: [line(d, "2")] }, f);
  assert.deepEqual(codes(r, 0), ["already-exists"]);
  assert.match(r.lines[0]?.findings[0]?.message ?? "", /op_already_exists/);
  assert.equal(evaluatePreflight({ ...base, lines: [line(d, "2")] }, f).ok, true);
});

test("payees: an address that only ever sent dust is critical to pay, and a dust sender that imitates a known payee is named", () => {
  const known = G();
  const poison = G();
  const window = { head: 2, tail: 2 };
  const nl = (to: string, n: number): PayeeLine => line(to, "1", { kind: "native" }, {}, n);
  const findings = checkPayees([nl(poison, 1)], [], undefined, new Set([poison]));
  const dust = findings.find((x) => x.code === "dust-sender");
  assert.equal(dust?.severity, "critical");
  assert.match(dust?.message ?? "", new RegExp(poison));
  assert.match(
    dust?.message ?? "",
    /the pool's word/,
    "the list is the pool's, and the text says so",
  );
  // A payee the treasury has actually paid is not flagged, even if it once sent dust.
  const paid = checkPayees(
    [nl(poison, 1)],
    [{ address: poison, source: "chain" }],
    undefined,
    new Set([poison]),
  );
  assert.equal(
    paid.some((x) => x.code === "dust-sender"),
    false,
  );
  let imitation = G();
  while (!lookalike(known, imitation, window.head, window.tail)) imitation = G();
  const attempts = poisoningAttempts(
    [imitation, poison],
    [{ address: known, source: "chain" }],
    window,
  );
  assert.deepEqual(attempts, [{ sender: imitation, imitates: known }]);
  const r = evaluatePreflight(
    { ...base, lines: [line(poison, "1")], dustSenders: [poison] },
    facts({
      accounts: [
        [treasury, account()],
        [poison, account()],
      ],
    }),
  );
  assert.equal(r.needsConfirmation, true);
});

// ---- execution re-check, aggregation, decimals, issuer and frozen treasury ----

test("at execution only the destinations the proposal creates may be missing; a payment to one closed since drafting is refused", () => {
  const closed = G();
  const made = G();
  const f = facts({
    accounts: [
      [treasury, account()],
      [closed, null],
      [made, null],
    ],
  });
  const r = evaluatePreflight(
    {
      ...base,
      createsAccounts: new Set([made]),
      lines: [
        line(closed, "5", { kind: "native" }, { creates: false }, 1),
        line(made, "5", { kind: "native" }, { creates: true }, 2),
      ],
    },
    f,
  );
  assert.deepEqual(codes(r, 0), ["no-account"]);
  assert.match(r.lines[0]?.findings[0]?.message ?? "", /closed since the proposal was drafted/);
  assert.deepEqual(codes(r, 1), ["creates-account"]);
  assert.equal(r.ok, false);
});

test("two lines to one missing account create it once, and two lines to one trustline are judged together", () => {
  const d = G();
  const f = facts({
    accounts: [
      [treasury, account(1000n * XLM)],
      [d, null],
    ],
  });
  const r = evaluatePreflight(
    {
      ...base,
      allowCreate: true,
      lines: [line(d, "3", { kind: "native" }, {}, 1), line(d, "4", { kind: "native" }, {}, 2)],
    },
    f,
  );
  assert.equal(r.ok, true);
  assert.equal(r.lines[0]?.creates, true);
  assert.equal(r.lines[1]?.creates, false);
  assert.deepEqual(codes(r, 1), ["created-earlier"]);
  const payee = G();
  const g = facts({
    accounts: [
      [treasury, account()],
      [payee, account()],
      [issuer, account()],
    ],
    trust: [
      [trustKey(treasury, USD), trust(line0.authorized, 500n * XLM)],
      [trustKey(payee, USD), trust(line0.authorized, 0n, 100n * XLM)],
    ],
  });
  const two = evaluatePreflight(
    { ...base, lines: [line(payee, "60", USD, {}, 1), line(payee, "60", USD, {}, 2)] },
    g,
  );
  assert.deepEqual(codes(two, 0), []);
  assert.deepEqual(codes(two, 1), ["line-full"]);
  assert.match(two.lines[1]?.findings[0]?.message ?? "", /would need 120/);
  assert.equal(two.ok, false);
});

test("amounts are read with the token's own decimals, and an amount with more places than the token has is refused", () => {
  const token = C();
  const d = G();
  const withDecimals = (n?: number) =>
    facts({
      accounts: [[d, account()]],
      balances: [[token, 5000n * 1_000_000n]],
      ...(n === undefined ? {} : { decimals: [[token, n] as [string, number]] }),
    });
  const asset = { kind: "contract", contract: token } as const;
  const run = (amount: string, n?: number) =>
    evaluatePreflight({ ...base, kind: "smart", lines: [line(d, amount, asset)] }, withDecimals(n));
  const ok = run("100", 6);
  assert.equal(ok.ok, true);
  assert.match(
    ok.treasury.map((x) => x.message).join("|"),
    /holds 5000 token C\w+\.\.\.\w+; this pays 100 token C/,
  );
  const bad = run("100.1234567", 6);
  assert.equal(bad.ok, false);
  assert.deepEqual(
    codes(bad, 0).filter((c) => c !== "opaque-token"),
    ["decimals-mismatch"],
  );
  assert.match(bad.lines[0]?.findings[0]?.message ?? "", /6 decimals/);
  const unknown = run("100");
  assert.deepEqual(
    codes(unknown, 0).filter((c) => c !== "opaque-token"),
    ["decimals-unknown"],
  );
  assert.equal(unknown.ok, false);
  // A line made from an existing proposal carries exact units: shown at the token's scale, not seven.
  const fromProposal = evaluatePreflight(
    {
      ...base,
      kind: "smart",
      lines: [line(d, "100", asset, { units: 100_000_000n })],
    },
    withDecimals(6),
  );
  assert.equal(fromProposal.lines[0]?.amount, "100");
  assert.match(
    fromProposal.treasury.map((x) => x.message).join("|"),
    /holds 5000 token C\w+\.\.\.\w+; this pays 100 token C/,
  );
});

test("an issuer pays its own asset without a trustline, and a frozen treasury trustline is caught", () => {
  const d = G();
  const mine = { kind: "issued", code: "USD", issuer: treasury } as const;
  const f = facts({
    accounts: [
      [treasury, account()],
      [d, account()],
    ],
    trust: [[trustKey(d, mine), trust(line0.authorized)]],
  });
  const r = evaluatePreflight({ ...base, lines: [line(d, "5", mine)] }, f);
  assert.equal(r.ok, true, JSON.stringify(r.treasury));
  assert.equal(
    r.treasury.some((x) => x.code === "treasury-issuer"),
    true,
  );
  const frozen = facts({
    accounts: [
      [treasury, account()],
      [d, account()],
      [issuer, account()],
    ],
    trust: [
      [trustKey(treasury, USD), trust(0, 500n * XLM)],
      [trustKey(d, USD), trust(line0.authorized)],
    ],
  });
  const fr = evaluatePreflight({ ...base, lines: [line(d, "5", USD)] }, frozen);
  assert.equal(fr.ok, false);
  assert.equal(
    fr.treasury.some((x) => x.code === "treasury-frozen"),
    true,
  );
  assert.match(fr.treasury.map((x) => x.message).join("|"), /op_src_not_authorized/);
});

test("the treasury balance check counts the fee the proposal carries, and nothing when a fee-bump pays", () => {
  const d = G();
  const f = facts({
    accounts: [
      [treasury, account(10n * XLM)],
      [d, account()],
    ],
  });
  // spendable is 10 - 1 (reserve) - fee
  const carried = 5n * XLM;
  const short = evaluatePreflight({ ...base, lines: [line(d, "4.5")], treasuryFee: carried }, f);
  assert.equal(short.treasury[0]?.code, "treasury-short");
  assert.match(short.treasury[0]?.message ?? "", /5 XLM kept back for the fee/);
  const bumped = evaluatePreflight({ ...base, lines: [line(d, "4.5")], treasuryFee: 0n }, f);
  assert.equal(bumped.ok, true);
  assert.doesNotMatch(bumped.treasury[0]?.message ?? "", /fee/);
  // Without a given fee the minimum for each line is assumed, as before.
  const assumed = evaluatePreflight({ ...base, lines: [line(d, "8.9999")] }, f);
  assert.equal(assumed.ok, true);
});

test("a payment read from a proposal names the asset its token wraps on every line", () => {
  const d = G();
  const native = C();
  const other = C();
  const run = (token: string, wraps: [string, PayeeLine["asset"]][]) =>
    evaluatePreflight(
      {
        ...base,
        kind: "smart",
        lines: [line(d, "1", { kind: "contract", contract: token })],
        smart: {
          headroom: {
            token,
            headroom: {
              limit: 100n * XLM,
              periodLedgers: 17280,
              spent: 0n,
              remaining: 100n * XLM,
              ledger: 100,
              releases: [],
              source: "policy-history" as const,
            },
          },
        },
      },
      facts({
        accounts: [[d, account()]],
        balances: [[token, 10_000n * XLM]],
        decimals: [[token, 7]],
        wraps,
      }),
    );
  const xlm = run(native, [[native, { kind: "native" }]]);
  assert.equal(xlm.lines[0]?.asset, "XLM");
  assert.deepEqual(
    xlm.treasury.map((x) => x.message),
    [
      "The treasury holds 10000 XLM; this pays 1 XLM.",
      "Within the spending limit: 1 XLM of 100 XLM free.",
    ],
  );
  const unnamed = `token ${short(other)}`;
  assert.equal(
    run(other, []).treasury[0]?.message,
    `The treasury holds 10000 ${unnamed}; this pays 1 ${unnamed}.`,
  );
});

test("a page's check says it runs again before Execute sends anything, and the command line still says carried execute", () => {
  const report = {
    lines: [],
    treasury: [],
    payees: [],
    failures: 0,
    needsConfirmation: false,
    advisory: ADVISORY,
  } as unknown as Parameters<typeof renderPreflight>[0];
  assert.match(renderPreflight(report), /runs again before carried execute sends anything/);
  const page = renderPreflight(report, { surface: "web" });
  assert.match(page, /runs again before Execute sends anything/);
  assert.doesNotMatch(page, /carried execute/);
});
