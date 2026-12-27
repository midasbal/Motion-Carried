import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, StrKey, xdr } from "@stellar/stellar-sdk";
import { describeProposal } from "../accounts/decode.js";
import { assembleProposal, type SmartCall } from "../accounts/proposal.js";
import type { PolicyView, RuleView } from "../accounts/rules.js";
import { delegatedSigner } from "../accounts/signers.js";
import { TESTNET_POLICIES } from "../accounts/template.js";
import { orderNotes } from "../books/links.js";
import { GovernRefused, planSmartGovernance, smartGovernCalls } from "../govern/smart.js";
import { smartPlanText } from "../govern/smart-text.js";
import { TESTNET } from "../network.js";
import type { PoolClient } from "../pool/client.js";
import type { SmartState } from "../proposals/revalidate.js";
import { TESTNET_CONTRACTS as C } from "../testnet-contracts.js";
import { STANDING_ORDER_WASM_HASH } from "./pin.js";
import type { OrderState, OrderTerms } from "./terms.js";

const raw = (n: number): Uint8Array => new Uint8Array(32).fill(n);
const contract = (n: number): string => StrKey.encodeContract(raw(n));
const account = (n: number): string => StrKey.encodeEd25519PublicKey(raw(n));
const ACCOUNT = contract(1);
const TOKEN = contract(2);
const POLICY = contract(7);
const POLICY_TWO = contract(8);
const PAYEE = account(9);
const team = [1, 2, 3, 4].map((n) => delegatedSigner(account(n)));
const MAX_TTL = 3_110_400;

const threshold = (n: number): PolicyView => ({
  address: TESTNET_POLICIES.threshold,
  kind: "threshold",
  threshold: n,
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
  policies: [
    threshold(2),
    {
      address: TESTNET_POLICIES.spendingLimit,
      kind: "spending-limit",
      limit: 5_000_0000000n,
      periodLedgers: 17_280,
    },
  ],
};

const NOW = 1_790_000_000;
const TERMS: OrderTerms = {
  payee: PAYEE,
  amount: 1_500_0000000n,
  periodSeconds: 2_592_000n,
  payments: 12,
  firstDue: BigInt(NOW) + 7n * 86_400n,
};
const state = (rules: RuleView[]): SmartState => ({
  ledger: 1_000_000,
  closeTime: NOW,
  wasmHash: C.accountWasmHash,
  rules,
  wasmHashes: { [POLICY]: STANDING_ORDER_WASM_HASH },
});
const existing = (id: number, policy: string): RuleView => {
  const s: OrderState = {
    token: TOKEN,
    payee: PAYEE,
    amount: 1n,
    periodSeconds: 60n,
    payments: 3,
    paymentsLeft: 3,
    nextDue: BigInt(NOW),
  };
  return {
    id,
    name: `old ${id}`,
    scope: { kind: "call", contract: TOKEN },
    validUntil: null,
    signers: [],
    policies: [{ address: policy, kind: "standing-order", order: s }],
  };
};
const op = (
  over: Partial<{
    policy: string;
    name: string;
    terms: OrderTerms;
    validUntil: number | null;
  }> = {},
) =>
  ({
    kind: "add-order",
    ruleId: -1,
    token: TOKEN,
    policy: over.policy ?? POLICY,
    name: over.name ?? "rent-acme",
    terms: over.terms ?? TERMS,
    validUntil: over.validUntil === undefined ? null : over.validUntil,
  }) as const;
const plan = (rules: RuleView[], ops: ReturnType<typeof op>[], maxEntryTtl = MAX_TTL) =>
  planSmartGovernance({
    account: ACCOUNT,
    state: state(rules),
    ops,
    maxEntryTtl,
    units: { [TOKEN]: { symbol: "USDC", decimals: 7 } },
  });
const refusal = (fn: () => unknown): string[] => {
  try {
    fn();
  } catch (e) {
    if (e instanceof GovernRefused) return [...e.reasons];
    throw e;
  }
  assert.fail("expected a refusal");
};

test("creating an order plans one call that adds a signer-less rule with the order's terms", () => {
  const p = plan([gov, payout], [op()]);
  assert.equal(p.steps.length, 1);
  assert.equal(p.via, 1);
  const added = p.after.find((r) => r.name === "rent-acme");
  assert.equal(added?.signers.length, 0);
  assert.equal(added?.policies[0]?.kind, "standing-order");
  const calls = smartGovernCalls(p, new Map());
  assert.equal(calls.calls[0]?.function, "add_context_rule");
  assert.deepEqual(calls.ruleIds, [1]);
  // The call decodes, read back, to the same order.
  const call = calls.calls[0] as NonNullable<(typeof calls.calls)[0]>;
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({
        address: new Address(ACCOUNT).toScAddress(),
        nonce: xdr.Int64.fromString("7"),
        signatureExpirationLedger: 5_000_000,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(call.contract).toScAddress(),
          functionName: call.function,
          args: [...call.args],
        }),
      ),
      subInvocations: [],
    }),
  });
  const proposal = assembleProposal({
    network: TESTNET,
    account: ACCOUNT,
    wasmHash: C.accountWasmHash,
    call,
    entry,
    ruleIds: [1],
  });
  const d = describeProposal(
    proposal,
    { [TOKEN]: { symbol: "USDC", decimals: 7 } },
    { ...state([gov, payout]) },
  );
  assert.ok(
    d.lines.some((l) =>
      l.text.includes(`Policy: standing order (${POLICY}): pays exactly 1500 USDC to ${PAYEE}`),
    ),
  );
  assert.ok(d.warnings.some((w) => w.code === "standing-order-unsigned"));
  // The plan text names the new order.
  const text = smartPlanText(p, {
    units: { [TOKEN]: { symbol: "USDC", decimals: 7 } },
    ledger: 1_000_000,
  }).join("\n");
  assert.match(text, /Create a standing order "rent-acme": 12 payments of 1500 USDC/);
  assert.match(text, /NEW standing order "rent-acme": anyone may send exactly 1500 USDC to G/);
  assert.match(
    text,
    /warning: Anyone can send each of these payments, and no approval is asked for them\./,
  );
});

test("creating an order is refused beside a rule anyone can use, with the rule named", () => {
  const open: RuleView = { ...payout, id: 6, name: "open", signers: [], policies: [] };
  const reasons = refusal(() =>
    plan(
      [
        gov,
        payout,
        {
          ...open,
          policies: [
            { address: C.spendingLimitPolicy, kind: "spending-limit", limit: 1n, periodLedgers: 1 },
          ],
        },
      ],
      [op()],
    ),
  );
  assert.ok(
    reasons.some((r) => /rule "open" \(rule 6\) can be used without a signature/.test(r)),
    reasons.join("\n"),
  );
});

test("creating an order is refused when the treasury already has orders of another deployment", () => {
  const reasons = refusal(() => plan([gov, payout, existing(5, POLICY_TWO)], [op()]));
  assert.ok(
    reasons.some((r) => /2 different deployments of the policy/.test(r)),
    reasons.join("\n"),
  );
  // The same deployment is fine.
  assert.doesNotThrow(() => plan([gov, payout, existing(5, POLICY)], [op({ name: "second" })]));
});

test("creating an order is refused when a rule is scoped to the policy contract", () => {
  const onPolicy: RuleView = {
    ...gov,
    id: 9,
    name: "on policy",
    scope: { kind: "call", contract: POLICY },
  };
  const reasons = refusal(() => plan([gov, payout, onPolicy], [op()]));
  assert.ok(reasons.some((r) => /scoped to the standing order policy contract itself/.test(r)));
});

test("an order the contract would refuse for its lifetime is refused with the reason and the longest period today", () => {
  const quarterly = { ...TERMS, periodSeconds: 90n * 86_400n };
  const reasons = refusal(() => plan([gov, payout], [op({ terms: quarterly })]));
  assert.equal(reasons.length, 1);
  assert.match(reasons[0] ?? "", /the contract would refuse a period of 90 days/);
  assert.match(reasons[0] ?? "", /longer than 66 days 9 hours today/);
  const farStart = { ...TERMS, firstDue: BigInt(NOW) + 100n * 86_400n };
  assert.match(
    refusal(() => plan([gov, payout], [op({ terms: farStart })]))[0] ?? "",
    /a first payment 100 days from now/,
  );
  // A first payment that is already due needs no wait.
  assert.doesNotThrow(() => plan([gov, payout], [op({ terms: { ...TERMS, firstDue: 1n } })]));
  // Without the network's limit nothing can be promised.
  assert.match(
    refusal(() =>
      planSmartGovernance({ account: ACCOUNT, state: state([gov, payout]), ops: [op()] }),
    )[0] ?? "",
    /longest time to keep a stored entry was not read/,
  );
});

test("terms, names and ends the contract or the account would refuse are refused together", () => {
  const reasons = refusal(() =>
    plan(
      [gov, payout],
      [
        op({
          name: "a name that is far too long for a rule",
          terms: { ...TERMS, amount: 0n, payments: 0 },
          validUntil: 5,
        }),
      ],
    ),
  );
  assert.ok(reasons.length >= 4, reasons.join("\n"));
  assert.ok(reasons.some((r) => /name must be from 1 to 20 bytes/.test(r)));
  assert.ok(reasons.some((r) => /not after the current ledger/.test(r)));
  assert.ok(
    refusal(() => plan([gov, { ...payout, name: "rent-acme" }], [op()])).some((r) =>
      /already exists/.test(r),
    ),
  );
});

test("cancelling an order is a plain removal of its rule, and the plan says what is lost", () => {
  const rules = [gov, payout, existing(5, POLICY)];
  const p = planSmartGovernance({
    account: ACCOUNT,
    state: state(rules),
    ops: [{ kind: "remove-rule", ruleId: 5 }],
    maxEntryTtl: MAX_TTL,
  });
  assert.equal(p.steps.length, 1);
  assert.equal(smartGovernCalls(p, new Map()).calls[0]?.function, "remove_context_rule");
  assert.equal(
    p.after.some((r) => r.id === 5),
    false,
  );
});

test("an order cannot pay a policy, a verifier, the batch contract or the treasury as its token", () => {
  const batch = contract(30);
  const refused = (token: string) =>
    refusal(() =>
      planSmartGovernance({
        account: ACCOUNT,
        state: state([gov, payout]),
        ops: [{ ...op(), token }],
        maxEntryTtl: MAX_TTL,
        batchContracts: [batch],
        units: {},
      }),
    ).join(" ");
  for (const token of [
    C.thresholdPolicy,
    C.spendingLimitPolicy,
    C.webauthnVerifier,
    C.ed25519Verifier,
    batch,
    ACCOUNT,
  ]) {
    assert.match(
      refused(token),
      /cannot be (the treasury itself|the batch payout contract|a policy or verifier contract)/,
      token,
    );
  }
});

test("an order cannot pay a policy, a verifier, the batch contract or its own token contract as its payee", () => {
  const batch = contract(30);
  const refused = (payee: string) =>
    refusal(() =>
      planSmartGovernance({
        account: ACCOUNT,
        state: state([gov, payout]),
        ops: [op({ terms: { ...TERMS, payee } })],
        maxEntryTtl: MAX_TTL,
        batchContracts: [batch],
        units: {},
      }),
    ).join(" ");
  for (const payee of [C.thresholdPolicy, C.webauthnVerifier, batch]) {
    assert.match(refused(payee), /payee cannot be a policy, verifier or batch contract/, payee);
  }
  assert.match(refused(TOKEN), /payee cannot be the order's own token contract/);
  assert.match(refused(ACCOUNT), /payee cannot be the treasury itself/);
});

test("a payment sent under an order is named with its rule and the proposal that made it, never as a payment with no proposal", async () => {
  const p = plan([gov, payout], [op()]);
  const call = smartGovernCalls(p, new Map()).calls[0] as SmartCall;
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({
        address: new Address(ACCOUNT).toScAddress(),
        nonce: xdr.Int64.fromString("7"),
        signatureExpirationLedger: 5_000_000,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(call.contract).toScAddress(),
          functionName: call.function,
          args: [...call.args],
        }),
      ),
      subInvocations: [],
    }),
  });
  const made = assembleProposal({
    network: TESTNET,
    account: ACCOUNT,
    wasmHash: C.accountWasmHash,
    call,
    entry,
    ruleIds: [1],
  });
  const client = {
    listAll: async () => ({
      items: [{ id: "ab".repeat(32), purpose: "governance" }],
      truncated: false,
    }),
    fetch: async () => ({ proposal: { chunks: [{ signable: made }] }, number: 4 }),
  } as unknown as PoolClient;
  const live = p.after.find((r) => r.name === "rent-acme") as RuleView;
  const rule = { ...live, id: 7 };
  const notes = await orderNotes(client, ACCOUNT, [gov, payout, rule]);
  assert.equal(notes.size, 1);
  assert.equal(
    notes.get(7),
    'sent under the standing order "rent-acme" (rule 7), which needs no approval; the order was made by proposal #4',
  );
  // With no pool, or a pool that cannot answer, the order is still named.
  const alone = await orderNotes(undefined, ACCOUNT, [gov, payout, rule]);
  assert.equal(
    alone.get(7),
    'sent under the standing order "rent-acme" (rule 7), which needs no approval',
  );
  // A treasury with no order has nothing to say.
  assert.equal((await orderNotes(client, ACCOUNT, [gov, payout])).size, 0);
});
