import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import { describeProposal } from "../accounts/decode.js";
import { policiesMap } from "../accounts/deploy.js";
import { type Finding, lintRules } from "../accounts/linter.js";
import { assembleProposal, type SmartCall, type SmartProposal } from "../accounts/proposal.js";
import { type PolicyView, type RuleView, scopeScVal } from "../accounts/rules.js";
import { delegatedSigner } from "../accounts/signers.js";
import { TESTNET_POLICIES } from "../accounts/template.js";
import { MAINNET, TESTNET } from "../network.js";
import { u32, vec, voidVal, xdrString } from "../scval.js";
import { TESTNET_CONTRACTS as C } from "../testnet-contracts.js";
import {
  hostMaxTtl,
  lifetimeProblem,
  longestSpanSeconds,
  MAX_PAYMENTS,
  MIN_PERIOD_SECONDS,
} from "./lifetime.js";
import {
  isStandingOrderWasm,
  notDeployedMessage,
  STANDING_ORDER_WASM_HASH,
  standingOrderPolicy,
} from "./pin.js";
import {
  type OrderState,
  type OrderTerms,
  orderParamsScVal,
  readOrderParams,
  termsProblems,
} from "./terms.js";

const raw = (n: number): Uint8Array => new Uint8Array(32).fill(n);
const contract = (n: number): string => StrKey.encodeContract(raw(n));
const account = (n: number): string => StrKey.encodeEd25519PublicKey(raw(n));
export const ACCOUNT = contract(1);
export const TOKEN = contract(2);
export const POLICY = contract(7);
export const POLICY_TWO = contract(8);
export const PAYEE = account(9);

const team = [1, 2, 3, 4].map((n) => delegatedSigner(account(n)));
const threshold = (n: number): PolicyView => ({
  address: TESTNET_POLICIES.threshold,
  kind: "threshold",
  threshold: n,
});
const limitPolicy = (): PolicyView => ({
  address: TESTNET_POLICIES.spendingLimit,
  kind: "spending-limit",
  limit: 5_000_0000000n,
  periodLedgers: 17_280,
});

const FIRST_DUE = 1_800_000_000n;
const MONTH = 2_592_000n;
const TERMS: OrderTerms = {
  payee: PAYEE,
  amount: 1_500_0000000n,
  periodSeconds: MONTH,
  payments: 12,
  firstDue: FIRST_DUE,
};
const state = (t: OrderTerms, left = t.payments, next = t.firstDue): OrderState => ({
  token: TOKEN,
  payee: t.payee,
  amount: t.amount,
  periodSeconds: t.periodSeconds,
  payments: t.payments,
  paymentsLeft: left,
  nextDue: next,
});
const orderPolicy = (policy = POLICY, s = state(TERMS)): PolicyView => ({
  address: policy,
  kind: "standing-order",
  order: s,
});

const gov: RuleView = {
  id: 1,
  name: "governance",
  scope: { kind: "call", contract: ACCOUNT },
  validUntil: null,
  signers: team,
  policies: [threshold(3)],
};
const payout: RuleView = {
  id: 2,
  name: "payout",
  scope: { kind: "call", contract: TOKEN },
  validUntil: null,
  signers: team,
  policies: [threshold(2), limitPolicy()],
};
const orderRule = (id = 5, policy = POLICY, validUntil: number | null = null): RuleView => ({
  id,
  name: `order ${id}`,
  scope: { kind: "call", contract: TOKEN },
  validUntil,
  signers: [],
  policies: [orderPolicy(policy)],
});
const lintCtx = { account: ACCOUNT, ledger: 1_000_000, closeTime: 1_790_000_000 };
const codes = (f: readonly Finding[], severity?: string): string[] =>
  f.filter((x) => !severity || x.severity === severity).map((x) => x.code);

// ---------------------------------------------------------------- the pin

test("the policy is pinned by its code hash and has an address on the test network only", () => {
  assert.equal(
    STANDING_ORDER_WASM_HASH,
    "855c61b7dd0ab3f9a8865b8b1420563079aca861f76cfa698530add8bb02865a",
  );
  assert.ok(isStandingOrderWasm(STANDING_ORDER_WASM_HASH.toUpperCase()));
  assert.ok(!isStandingOrderWasm("00".repeat(32)));
  assert.match(standingOrderPolicy(TESTNET) ?? "", /^C[A-Z2-7]{55}$/);
  assert.equal(standingOrderPolicy(MAINNET), undefined);
  assert.match(notDeployedMessage(MAINNET), /standing order policy is not deployed on mainnet yet/);
});

// ---------------------------------------------------------------- terms

test("order parameters round trip and anything that is not exactly an order is refused", () => {
  assert.deepEqual(readOrderParams(orderParamsScVal(TERMS)), TERMS);
  const muxed = StrKey.encodeMed25519PublicKey(
    Buffer.concat([Buffer.from(raw(9)), Buffer.from([0, 0, 0, 0, 0, 0, 0, 7])]),
  );
  assert.equal(readOrderParams(orderParamsScVal({ ...TERMS, payee: muxed }))?.payee, muxed);
  assert.equal(readOrderParams(undefined), undefined);
  assert.equal(readOrderParams(u32(1)), undefined);
  const entries = (orderParamsScVal(TERMS) as unknown as { map: xdr.ScMapEntry[] }).map;
  const missing = xdr.ScVal.scvMap(
    entries.filter((e) => e.key.type !== "scvSymbol" || e.key.value.toString() !== "amount"),
  );
  assert.equal(readOrderParams(missing), undefined);
  const wrongType = xdr.ScVal.scvMap(
    entries.map((e) =>
      e.key.type === "scvSymbol" && e.key.value.toString() === "payments"
        ? new xdr.ScMapEntry({ key: e.key, val: xdrString("12") })
        : e,
    ),
  );
  assert.equal(readOrderParams(wrongType), undefined);
});

test("terms the contract would refuse are named", () => {
  assert.deepEqual(termsProblems(TERMS, BigInt(MIN_PERIOD_SECONDS), MAX_PAYMENTS), []);
  const bad = termsProblems(
    { ...TERMS, amount: 0n, payments: 1001, periodSeconds: 59n, payee: "nope" },
    BigInt(MIN_PERIOD_SECONDS),
    MAX_PAYMENTS,
  );
  assert.equal(bad.length, 4);
});

// ---------------------------------------------------------------- the lifetime limit

test("the longest span follows the network's maximum entry time to live", () => {
  // Testnet today: 3,110,400 ledgers; the host reports one less; the margin is taken off; two seconds a ledger.
  assert.equal(hostMaxTtl(3_110_400), 3_110_399);
  assert.equal(longestSpanSeconds(3_110_400), 5_736_958n);
  assert.equal(
    lifetimeProblem({ waitSeconds: 0n, periodSeconds: 30n * 86_400n }, 3_110_400),
    undefined,
  );
  const quarter = lifetimeProblem({ waitSeconds: 0n, periodSeconds: 90n * 86_400n }, 3_110_400);
  assert.match(quarter ?? "", /a period of 90 days/);
  assert.match(quarter ?? "", /cannot wait or repeat for longer than 66 days 9 hours today/);
  const wait = lifetimeProblem({ waitSeconds: 100n * 86_400n, periodSeconds: 86_400n }, 3_110_400);
  assert.match(wait ?? "", /a first payment 100 days from now/);
  // The exact edge: the longest span fits, one second more does not.
  assert.equal(
    lifetimeProblem({ waitSeconds: 0n, periodSeconds: 5_736_958n }, 3_110_400),
    undefined,
  );
  assert.ok(lifetimeProblem({ waitSeconds: 0n, periodSeconds: 5_736_959n }, 3_110_400));
  // A network that keeps entries for less than the margin allows no order at all.
  assert.ok(lifetimeProblem({ waitSeconds: 0n, periodSeconds: 60n }, 100_000));
});

// ---------------------------------------------------------------- the defense

test("a treasury with an order and nothing else open has no order finding and no false alarm", () => {
  const f = lintRules([gov, payout, orderRule()], lintCtx);
  assert.deepEqual(codes(f, "error"), []);
  assert.deepEqual(
    codes(f, "warning").filter((c) => c !== "unknown-policy"),
    [],
  );
});

test("a rule usable without a signature beside an order is critical, whatever its reasons", () => {
  const noSigners: RuleView = {
    id: 6,
    name: "open",
    scope: { kind: "call", contract: TOKEN },
    validUntil: null,
    signers: [],
    policies: [
      {
        address: TESTNET_POLICIES.spendingLimit,
        kind: "spending-limit",
        limit: 1n,
        periodLedgers: 1,
      },
    ],
  };
  const f = lintRules([gov, payout, orderRule(), noSigners], lintCtx);
  const hit = f.find((x) => x.code === "order-unsigned-rule");
  assert.equal(hit?.severity, "error");
  assert.deepEqual(hit?.ruleIds, [6]);
  assert.match(
    hit?.message ?? "",
    /CRITICAL: rule "open" \(rule 6\) can be used without a signature/,
  );
  assert.match(hit?.message ?? "", /Remove the rule/);

  const zeroThreshold: RuleView = {
    ...payout,
    id: 7,
    name: "zero",
    policies: [threshold(0), limitPolicy()],
  };
  assert.ok(
    codes(lintRules([gov, payout, orderRule(), zeroThreshold], lintCtx)).includes(
      "order-unsigned-rule",
    ),
  );

  const unknownPolicy: RuleView = {
    ...payout,
    id: 8,
    name: "mystery",
    policies: [{ address: contract(40), kind: "unknown" }],
  };
  const u = lintRules([gov, payout, orderRule(), unknownPolicy], lintCtx);
  assert.equal(u.find((x) => x.code === "order-unread-rule")?.severity, "error");

  // Without any order the same rules raise none of these.
  assert.deepEqual(
    codes(lintRules([gov, payout, noSigners, zeroThreshold, unknownPolicy], lintCtx)).filter((c) =>
      c.startsWith("order-"),
    ),
    [],
  );
  // An expired order is not in force, so it does not make the others critical.
  const expired = orderRule(5, POLICY, 999_999);
  assert.deepEqual(
    codes(lintRules([gov, payout, expired, noSigners], lintCtx)).filter(
      (c) => c === "order-unsigned-rule",
    ),
    [],
  );
});

test("orders of two policy deployments on one treasury are critical", () => {
  const f = lintRules([gov, payout, orderRule(5, POLICY), orderRule(6, POLICY_TWO)], lintCtx);
  const hit = f.find((x) => x.code === "order-two-policies");
  assert.equal(hit?.severity, "error");
  assert.deepEqual([...(hit?.ruleIds ?? [])].sort(), [5, 6]);
  assert.ok(hit?.message.includes(POLICY) && hit.message.includes(POLICY_TWO));
  assert.deepEqual(
    codes(lintRules([gov, payout, orderRule(5), orderRule(6)], lintCtx)).filter(
      (c) => c === "order-two-policies",
    ),
    [],
  );
});

test("a rule scoped to the policy contract itself is critical", () => {
  const onPolicy: RuleView = {
    id: 9,
    name: "on policy",
    scope: { kind: "call", contract: POLICY },
    validUntil: null,
    signers: team,
    policies: [threshold(3)],
  };
  const f = lintRules([gov, payout, orderRule(), onPolicy], lintCtx);
  const hit = f.find((x) => x.code === "order-policy-scope");
  assert.equal(hit?.severity, "error");
  assert.deepEqual(hit?.ruleIds, [9]);
});

test("an order whose rule ends before it is due is a warning, and before its last payment another", () => {
  // The ledger is 1,000,000 at close time 1,790,000,000; five seconds a ledger.
  const early = orderRule(5, POLICY, 1_000_100); // ends in 500 seconds, long before FIRST_DUE
  const f = lintRules([gov, payout, early], lintCtx);
  const hit = f.find((x) => x.code === "order-ends-before-first-due");
  assert.equal(hit?.severity, "warning");
  assert.match(hit?.message ?? "", /can never pay/);
  assert.match(hit?.message ?? "", /ledger 1000100/);
  // Ends between the third and fourth payment: three can be made.
  const endsAt = Number(FIRST_DUE + 2n * MONTH + 1000n - 1_790_000_000n) / 5 + 1_000_000;
  const mid = lintRules([gov, payout, orderRule(5, POLICY, Math.floor(endsAt))], lintCtx);
  const last = mid.find((x) => x.code === "order-ends-before-last");
  assert.equal(last?.severity, "warning");
  assert.match(last?.message ?? "", /only 3 of the 12 payments left can be made/);
  // No end, or an end after the last payment, says nothing; without a close time nothing is compared.
  assert.deepEqual(
    codes(lintRules([gov, payout, orderRule()], lintCtx)).filter((c) => c.startsWith("order-ends")),
    [],
  );
  assert.deepEqual(
    codes(lintRules([gov, payout, early], { account: ACCOUNT, ledger: 1_000_000 })).filter((c) =>
      c.startsWith("order-ends"),
    ),
    [],
  );
});

// ---------------------------------------------------------------- the decode

const invocation = (call: SmartCall): xdr.SorobanAuthorizedInvocation =>
  new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(call.contract).toScAddress(),
        functionName: call.function,
        args: [...call.args],
      }),
    ),
    subInvocations: [],
  });

function proposalFor(call: SmartCall, ruleId = 1): SmartProposal {
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({
        address: new Address(ACCOUNT).toScAddress(),
        nonce: xdr.Int64.fromString("7"),
        signatureExpirationLedger: 5_000_000,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: invocation(call),
  });
  return assembleProposal({
    network: TESTNET,
    account: ACCOUNT,
    wasmHash: C.accountWasmHash,
    call,
    entry,
    ruleIds: [ruleId],
  });
}

const addOrderCall = (
  terms: OrderTerms,
  opts: { validUntil?: number; policy?: string; signers?: boolean; scopeToken?: string } = {},
): SmartCall => ({
  contract: ACCOUNT,
  function: "add_context_rule",
  args: [
    scopeScVal({ kind: "call", contract: opts.scopeToken ?? TOKEN }),
    xdrString("rent-acme"),
    opts.validUntil === undefined ? voidVal() : u32(opts.validUntil),
    vec(
      opts.signers
        ? team.map((s) => (s.kind === "delegated" ? new Address(s.address).toScVal() : voidVal()))
        : [],
    ),
    policiesMap([{ policy: opts.policy ?? POLICY, params: orderParamsScVal(terms) }]),
  ],
});

const UNITS = { [TOKEN]: { symbol: "USDC", decimals: 7 } };
const decodeCtx = {
  ledger: 1_000_000,
  closeTime: 1_790_000_000,
  rules: [gov, payout],
  wasmHashes: { [POLICY]: STANDING_ORDER_WASM_HASH, [POLICY_TWO]: "ab".repeat(32) },
};
const decode = (call: SmartCall, ctx: object = decodeCtx) =>
  describeProposal(proposalFor(call), UNITS, ctx);
const textOf = (d: ReturnType<typeof describeProposal>): string =>
  d.lines.map((l) => l.text).join("\n");

test("a rule that creates an order reads as a standing order, with its terms, its end and what anyone may do", () => {
  const d = decode(addOrderCall(TERMS));
  const text = textOf(d);
  assert.ok(
    text.includes(
      `Add a new rule named "rent-acme". Scope: only calls to the token USDC (contract ${TOKEN}); no expiry. Approved under rule 1.`,
    ),
    text,
  );
  assert.ok(!text.includes(" . "), "no stray space and full stop");
  assert.match(text, /Signers: none/);
  assert.ok(
    text.includes(
      `Policy: standing order (${POLICY}): pays exactly 1500 USDC to ${PAYEE} (no memo id), once every 30 days (2,592,000 seconds), 12 payments in all (18000 USDC), the first from 2027-01-15 08:00 UTC.`,
    ),
    text,
  );
  assert.match(
    text,
    /The rule ends: never \(the order stops by itself after its last payment\); the first payment is due from 2027-01-15 08:00 UTC\./,
  );
  const w = d.warnings.find((x) => x.code === "standing-order-unsigned");
  assert.equal(w?.severity, "warning");
  assert.match(
    w?.message ?? "",
    /^Anyone can send each of these payments, and no approval is asked for them\./,
  );
  assert.match(
    w?.message ?? "",
    /never sooner than 30 days after the last one, and it does not count against any payout limit/,
  );
  assert.match(
    w?.message ?? "",
    /Together the treasury can now pay out up to 5000 USDC per day through payouts its signers approve, plus 1500 USDC every 30 days to G.* by this standing order\./,
  );
  assert.deepEqual(
    d.warnings.map((x) => x.code),
    ["standing-order-unsigned"],
  );
});

test("the rule's end is printed beside the first due time, and an end before it warns in words", () => {
  const late = decode(addOrderCall(TERMS, { validUntil: 9_000_000 }));
  assert.match(
    textOf(late),
    /The rule ends: at ledger 9000000, expected 20\d\d-\d\d-\d\d \d\d:\d\d UTC; the first payment is due from 2027-01-15 08:00 UTC\./,
  );
  assert.deepEqual(
    late.warnings.map((x) => x.code),
    ["standing-order-unsigned"],
  );
  const early = decode(addOrderCall(TERMS, { validUntil: 1_000_100 }));
  const w = early.warnings.find((x) => x.code === "standing-order-ends-before-first-payment");
  assert.equal(w?.severity, "warning");
  assert.match(
    w?.message ?? "",
    /ends at ledger 1000100 \(expected .* UTC\), before the first payment is due \(2027-01-15 08:00 UTC\)\. The order would be accepted and could never pay/,
  );
  const mid = decode(
    addOrderCall(TERMS, {
      validUntil:
        Math.floor(Number(FIRST_DUE + 2n * MONTH + 1000n - 1_790_000_000n) / 5) + 1_000_000,
    }),
  );
  assert.match(
    mid.warnings.find((x) => x.code === "standing-order-ends-before-last-payment")?.message ?? "",
    /Only 3 of the 12 payments could be made/,
  );
  // Without the close time the end is shown by ledger and the comparison is not made.
  const unknown = decode(addOrderCall(TERMS, { validUntil: 1_000_100 }), {
    ...decodeCtx,
    closeTime: undefined,
  });
  assert.match(textOf(unknown), /its date is not known here/);
  assert.equal(
    unknown.warnings.some((x) => x.code === "standing-order-ends-before-first-payment"),
    false,
  );
});

test("a policy at any other code is never called a standing order", () => {
  const other = decode(addOrderCall(TERMS, { policy: POLICY_TWO }));
  const text = textOf(other);
  assert.ok(!/standing order/i.test(text.replace(/the standing order code/g, "")), text);
  assert.ok(other.warnings.some((x) => x.code === "unknown-policy"));
  // With no hashes read at all it is not called one either.
  const unread = decode(addOrderCall(TERMS), { ...decodeCtx, wasmHashes: undefined });
  assert.ok(!/Policy: standing order/.test(textOf(unread)));
  assert.ok(unread.warnings.some((x) => x.code === "unknown-policy"));
});

test("the standing order code on a rule it would refuse is shown as an unknown policy", () => {
  const withSigners = decode(addOrderCall(TERMS, { signers: true }));
  assert.ok(withSigners.warnings.some((x) => x.code === "unknown-policy"));
  assert.ok(!withSigners.warnings.some((x) => x.code === "standing-order-unsigned"));
  assert.match(textOf(withSigners), /the rule is not one the policy accepts/);
});

test("creating an order beside an open rule, or beside an order of another deployment, is critical in the decode", () => {
  const open: RuleView = { ...payout, id: 6, name: "open", signers: [], policies: [limitPolicy()] };
  const d = decode(addOrderCall(TERMS), { ...decodeCtx, rules: [gov, payout, open] });
  const hit = d.warnings.find((x) => x.code === "order-unsigned-rule");
  assert.equal(hit?.severity, "critical");
  const second = decode(addOrderCall(TERMS), {
    ...decodeCtx,
    rules: [gov, payout, orderRule(5, POLICY_TWO)],
  });
  assert.equal(second.warnings.find((x) => x.code === "order-two-policies")?.severity, "critical");
});

test("removing an order's rule says it cancels the order and how many payments were left", () => {
  const live = orderRule(5, POLICY);
  const rule: RuleView = {
    ...live,
    policies: [orderPolicy(POLICY, state(TERMS, 7, FIRST_DUE + 5n * MONTH))],
  };
  const d = decode(
    { contract: ACCOUNT, function: "remove_context_rule", args: [u32(5)] },
    { ...decodeCtx, rules: [gov, payout, rule] },
  );
  const text = textOf(d);
  assert.match(text, /Remove rule 5 "order 5"\./);
  assert.match(
    text,
    /This cancels the standing order on that rule: 7 of its 12 payments \(10500 USDC\) will never be sent\./,
  );
  assert.match(
    text,
    /anyone may send exactly 1500 USDC to G.* \(no memo id\), no sooner than every 30 days \(2,592,000 seconds\), 7 of 12 left/,
  );
  const done = decode(
    { contract: ACCOUNT, function: "remove_context_rule", args: [u32(5)] },
    {
      ...decodeCtx,
      rules: [gov, payout, { ...live, policies: [orderPolicy(POLICY, state(TERMS, 0))] }],
    },
  );
  assert.match(textOf(done), /a standing order that has finished: all 12 payments were made/);
});
