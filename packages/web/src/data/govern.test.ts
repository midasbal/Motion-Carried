import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assembleProposal,
  TESTNET_CONTRACTS as C,
  changeIdOf,
  composeAddSigner,
  composeExpiry,
  composeOrderCancel,
  composeOrderCreate,
  composeRemoveRule,
  composeRemoveSigner,
  composeThreshold,
  ed25519Signer,
  type GovernEnv,
  governPreviewLines,
  NATIVE_UNITS,
  newProposal,
  type OrderReads,
  openProposal,
  type PolicyView,
  planSmartGovernance,
  type RuleView,
  type SmartCall,
  type SmartState,
  STANDING_ORDER_WASM_HASH,
  signerLabeller,
  smartGovernCalls,
  TESTNET,
} from "@motion-carried/core";
import { Address, Keypair, StrKey, xdr } from "@stellar/stellar-sdk";
import { draftGovernance, governBuild, governScreen } from "./govern.js";
import { fakePool, testApp } from "./test-support.js";

const raw = (n: number): Uint8Array => new Uint8Array(32).fill(n);
const ACCOUNT = StrKey.encodeContract(raw(1));
const PAYEE = StrKey.encodeEd25519PublicKey(raw(9));
const POLICY = StrKey.encodeContract(raw(7));
const person = (n: number) => ed25519Signer(C.ed25519Verifier, raw(n));
const thr = (n: number): PolicyView => ({
  address: C.thresholdPolicy,
  kind: "threshold",
  threshold: n,
  policyId: 0,
});
const rule = (
  id: number,
  name: string,
  scope: RuleView["scope"],
  who: number[],
  t: number,
): RuleView => ({
  id,
  name,
  scope,
  validUntil: null,
  signers: who.map(person),
  signerIds: who,
  policies: [thr(t)],
});
const rules: RuleView[] = [
  rule(1, "governance", { kind: "call", contract: ACCOUNT }, [1, 2, 3, 4], 3),
  rule(2, "payout XLM", { kind: "call", contract: C.nativeAsset }, [1, 2, 3, 4], 2),
];
const state: SmartState = {
  ledger: 5_000_000,
  closeTime: 1_800_000_000,
  wasmHash: C.accountWasmHash,
  rules,
};
const run = { treasury: ACCOUNT, state, rules, named: new Map<string, string>() };
const app = testApp(fakePool({}));
const env = {} as GovernEnv;
const reads: OrderReads = {
  policiesReadable: async () => undefined,
  decimalsOf: async () => 7,
  policyOf: async () => POLICY,
};
const orderInput = {
  token: "native",
  to: PAYEE,
  amount: "1500",
  every: "30d",
  payments: 12,
  first: "2027-01-03T09:00",
};
const parse = (t: string, d: number): bigint => BigInt(Math.round(Number(t) * 10 ** d));
const planOf = (ops: Parameters<typeof planSmartGovernance>[0]["ops"]) =>
  planSmartGovernance(
    { account: ACCOUNT, state, ops, units: undefined },
    signerLabeller(new Map(), new Map()),
  );

const orderRule: RuleView = {
  ...rule(3, "order-x", { kind: "call", contract: C.nativeAsset }, [], 1),
  policies: [
    {
      address: POLICY,
      kind: "standing-order",
      policyId: 0,
      order: {
        token: C.nativeAsset,
        payee: PAYEE,
        amount: 15_000_000_000n,
        periodSeconds: 2_592_000n,
        payments: 12,
        paymentsLeft: 12,
        nextDue: 1_798_966_800n,
      },
    },
  ],
};

// The command line composes each change from its options with these core functions and plans the
// result with core's planner; the page must reach the same operations, so the same plan and change id.

test("a threshold change on the page reaches the composer with the rule and the number that were typed, and plans like the same composer called directly", async () => {
  const page = await governBuild(app, { kind: "threshold", rule: 2, to: 3 }, env, undefined)(run);
  const cli = composeThreshold({ rules, ruleTokens: ["2"], to: 3 });
  assert.deepEqual(page, cli);
  assert.equal(changeIdOf(planOf(page)), changeIdOf(planOf(cli)));
});

test("an order and a cancel on the page reach their composers with the terms and the rule that were typed", async () => {
  const create = await governBuild(
    app,
    { kind: "order-create", order: orderInput },
    env,
    reads,
  )(run);
  const cliCreate = await composeOrderCreate(reads, run, orderInput, parse);
  assert.deepEqual(create, cliCreate);
  assert.equal(create[0]?.kind, "add-order");
  const orderRules = [...rules, orderRule];
  const cancel = await governBuild(
    app,
    { kind: "order-cancel", rule: 3 },
    env,
  )({
    ...run,
    rules: orderRules,
  });
  assert.deepEqual(cancel, composeOrderCancel(orderRules, "3"));
  assert.deepEqual(cancel, [{ kind: "remove-rule", ruleId: 3 }]);
});

test("a classic treasury is sent to the command line, and nothing is read", async () => {
  const target = { classic: true, treasury: Keypair.random().publicKey() } as never;
  const out = await draftGovernance(
    app,
    target,
    { kind: "threshold", rule: 1, to: 2 },
    {} as never,
  );
  assert.equal(out.kind, "refused");
  if (out.kind === "refused") assert.match(out.why, /classic treasury.*command line/);
});

const labelOf = signerLabeller(new Map(), new Map());
/** The preview a person reads and the change id they type, for the operations a change stands for. */
function shown(ops: Parameters<typeof planSmartGovernance>[0]["ops"], on: RuleView[] = rules) {
  const at: SmartState = { ...state, rules: on };
  const plan = planSmartGovernance(
    { account: ACCOUNT, state: at, ops, units: NATIVE_UNITS, maxEntryTtl: 3_110_400 },
    labelOf,
  );
  const id = changeIdOf(plan);
  return {
    id,
    text: governPreviewLines({
      treasury: ACCOUNT,
      state: at,
      plan,
      changeId: id,
      label: labelOf,
    }).join("\n"),
  };
}

test("a fixed input gives the plan text and the change id written here, for each kind of change", async () => {
  const withOrder = [...rules, orderRule];
  const threshold = shown(await governBuild(app, { kind: "threshold", rule: 2, to: 3 }, env)(run));
  assert.equal(threshold.id, "4ad92043e783");
  assert.equal(
    threshold.text,
    'Change to the treasury CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526\n\n1 call, one transaction each, in this order:\n  1. Set the approvals "payout XLM" (rule 2) needs to 3\n\nAuthorized by "governance" (rule 1), which needs 3 of 4 approvals (signers: GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H (Ed25519 key), GABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEJXA (Ed25519 key), GABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQHGPC (Ed25519 key), GACAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAJJHP (Ed25519 key)).\n\nRules, now -> after:\n  "payout XLM" (rule 2):\n    needs 2 of 4 approvals  ->  3 of 4 approvals\n\nRules that can change the treasury itself after the change: "governance" (rule 1): 4 signers (GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H (Ed25519 key), GABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEJXA (Ed25519 key), GABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQHGPC (Ed25519 key), GACAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAJJHP (Ed25519 key)); needs 3 of 4 approvals; never ends\n\nNo change in who can act alone.\n\nFindings:\n  warning: The rule that changes the account "governance" (rule 1) needs the same 3 approvals as the payout rule "payout XLM" (rule 2). The same signers who approve payouts can therefore approve a call to the account\'s execute function, which moves any amount with no spending limit, so the spending limit only advises: it stops mistakes, not the signers. Governance should need more approvals than payouts.\n\nOpen proposals: not checked (the open proposals were not read). A change to the rules can end or hold a proposal that is waiting for approvals; run carried slots or look in the pool first.',
  );
  const create = shown(
    await governBuild(app, { kind: "order-create", order: orderInput }, env, reads)(run),
  );
  assert.equal(create.id, "91d75120aa1c");
  assert.equal(
    create.text,
    'Change to the treasury CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526\n\n1 call, one transaction each, in this order:\n  1. Create a standing order "order-GAEQSH7S": 12 payments of 1500 XLM to GAEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSH7S\n\nAuthorized by "governance" (rule 1), which needs 3 of 4 approvals (signers: GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H (Ed25519 key), GABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEJXA (Ed25519 key), GABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQHGPC (Ed25519 key), GACAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAJJHP (Ed25519 key)).\n\nRules, now -> after:\n  NEW standing order "order-GAEQSH7S": anyone may send exactly 1500 XLM to GAEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSH7S (no memo id), no sooner than every 30 days (2,592,000 seconds), 12 of 12 left (18000 XLM), the next from 2027-01-03 09:00 UTC; the rule never ends\n\nRules that can change the treasury itself after the change: "governance" (rule 1): 4 signers (GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H (Ed25519 key), GABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEJXA (Ed25519 key), GABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQHGPC (Ed25519 key), GACAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAJJHP (Ed25519 key)); needs 3 of 4 approvals; never ends\n\nNo change in who can act alone.\n\nFindings:\n  warning: Anyone can send each of these payments, and no approval is asked for them. The rule can pay only this payee this amount, never sooner than 30 days after the last one, and it does not count against any payout limit of the treasury. Together the treasury can now pay out 1500 XLM every 30 days to GAEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSH7S by this standing order.\n\nOpen proposals: not checked (the open proposals were not read). A change to the rules can end or hold a proposal that is waiting for approvals; run carried slots or look in the pool first.',
  );
  const cancel = shown(
    await governBuild(app, { kind: "order-cancel", rule: 3 }, env)({ ...run, rules: withOrder }),
    withOrder,
  );
  assert.equal(cancel.id, "60a484c28a6a");
  assert.equal(
    cancel.text,
    'Change to the treasury CAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC526\n\n1 call, one transaction each, in this order:\n  1. Remove "order-x" (rule 3)\n\nAuthorized by "governance" (rule 1), which needs 3 of 4 approvals (signers: GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H (Ed25519 key), GABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEJXA (Ed25519 key), GABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQHGPC (Ed25519 key), GACAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAJJHP (Ed25519 key)).\n\nRules, now -> after:\n  "order-x" (rule 3): REMOVED (it had 0 signers, needed 1 of 0 approvals)\n\nRules that can change the treasury itself after the change: "governance" (rule 1): 4 signers (GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H (Ed25519 key), GABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEJXA (Ed25519 key), GABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQHGPC (Ed25519 key), GACAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAJJHP (Ed25519 key)); needs 3 of 4 approvals; never ends\n\nNo change in who can act alone.\n\nFindings: none.\n\nOpen proposals: not checked (the open proposals were not read). A change to the rules can end or hold a proposal that is waiting for approvals; run carried slots or look in the pool first.',
  );
});

test("removing a standing order says what the rule was on a page, and the command line's line is unchanged", async () => {
  const withOrder = [...rules, orderRule];
  const ops = await governBuild(
    app,
    { kind: "order-cancel", rule: 3 },
    env,
  )({ ...run, rules: withOrder });
  const at: SmartState = { ...state, rules: withOrder };
  const plan = planSmartGovernance(
    { account: ACCOUNT, state: at, ops, units: NATIVE_UNITS, maxEntryTtl: 3_110_400 },
    labelOf,
  );
  const planned = {
    treasury: ACCOUNT,
    state: at,
    plan,
    changeId: changeIdOf(plan),
    label: labelOf,
  };
  const page = governPreviewLines(planned, "web").join("\n");
  const commandLine = governPreviewLines(planned).join("\n");
  assert.doesNotMatch(page, /needed 1 of 0 approvals|had 0 signers/);
  assert.match(page, /"order-x" \(rule 3\): REMOVED \(a standing order: a rule with no signers/);
  assert.match(commandLine, /REMOVED \(it had 0 signers, needed 1 of 0 approvals\)/);
});

test("a signer, a limit, an end and a rule removal on the page reach the same composers as the govern commands, with the same operations and change id", async () => {
  const dana = person(5);
  const add = await governBuild(
    app,
    { kind: "signers-add", signers: [dana], rules: [], thresholds: ["1=4"] },
    env,
  )(run);
  const cliAdd = composeAddSigner({
    rules,
    treasury: ACCOUNT,
    signers: [dana],
    thresholds: ["1=4"],
  });
  assert.deepEqual(add, cliAdd);
  // With no rule named, a new signer joins every rule that carries the whole team, then the threshold is raised.
  assert.deepEqual(
    add.map((o) => o.kind),
    ["add-signer", "add-signer", "set-threshold"],
  );
  assert.equal(changeIdOf(planOf(add)), changeIdOf(planOf(cliAdd)));
  const remove = await governBuild(
    app,
    { kind: "signers-remove", signers: [person(4)], rules: [2], thresholds: [] },
    env,
  )(run);
  assert.deepEqual(remove, composeRemoveSigner({ rules, signers: [person(4)], ruleTokens: ["2"] }));
  assert.deepEqual(remove, [{ kind: "remove-signer", ruleId: 2, signer: person(4) }]);
  const limited = await governBuild(
    app,
    { kind: "limit", rule: 2, amount: "250" },
    env,
    undefined,
    async () => 7,
  )(run);
  assert.deepEqual(limited, [{ kind: "set-limit", ruleId: 2, limit: parse("250", 7) }]);
  const ends = await governBuild(
    app,
    { kind: "expiry", rule: 2, end: "days", value: 30 },
    env,
  )(run);
  assert.deepEqual(
    ends,
    composeExpiry({ rules, ledger: state.ledger, ruleTokens: ["2"], untilDays: 30 }),
  );
  const never = await governBuild(app, { kind: "expiry", rule: 2, end: "none" }, env)(run);
  assert.deepEqual(never, [{ kind: "set-expiry", ruleId: 2, ledger: null }]);
  const gone = await governBuild(app, { kind: "rule-remove", rule: 2 }, env)(run);
  assert.deepEqual(gone, composeRemoveRule({ rules, ruleTokens: ["2"] }));
});

/** A proposal that creates an order paying `payee`, built the way the planner builds it. */
function orderProposal(payee: string) {
  const plan = planSmartGovernance({
    account: ACCOUNT,
    state: { ...state, wasmHashes: { [POLICY]: STANDING_ORDER_WASM_HASH } },
    ops: [
      {
        kind: "add-order",
        ruleId: -1,
        token: C.nativeAsset,
        policy: POLICY,
        name: "rent",
        terms: {
          payee,
          amount: 100_0000000n,
          periodSeconds: 2_592_000n,
          payments: 3,
          firstDue: BigInt(state.closeTime ?? 0) + 7n * 86_400n,
        },
        validUntil: null,
      },
    ],
    maxEntryTtl: 3_110_400,
    units: {},
  });
  const { calls, ruleIds } = smartGovernCalls(plan, new Map());
  return proposalOfCalls(calls, ruleIds);
}

function proposalOfCalls(calls: readonly SmartCall[], ruleIds: readonly number[]) {
  const chunks = calls.map((call: SmartCall, i: number) => ({
    signable: assembleProposal({
      network: TESTNET,
      account: ACCOUNT,
      wasmHash: C.accountWasmHash,
      call,
      entry: new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
          new xdr.SorobanAddressCredentials({
            address: new Address(ACCOUNT).toScAddress(),
            nonce: xdr.Int64.fromString(String(900 + i)),
            signatureExpirationLedger: 6_000_000,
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
      }),
      ruleIds: [ruleIds[i] as number],
    }),
  }));
  return openProposal(
    newProposal({
      kind: "smart",
      network: "testnet",
      creator: Keypair.random().publicKey(),
      createdAt: 1_800_000_000,
      chunks: chunks.map((c) => c.signable),
    }),
    1_800_000_000,
  );
}

test("when a standing order is proposed, its payee goes through the same first-payee guard and typed confirmation as when it is approved", async () => {
  const payee = Keypair.random().publicKey();
  const screen = await governScreen(app, orderProposal(payee), "abc123def456", []);
  assert.deepEqual(
    screen.plan.firstPayees,
    [payee],
    "the order's payee is asked for by its last characters",
  );
  assert.equal(screen.plan.kind, "type-id", "a governance change is always typed");
  assert.ok(screen.payeeCheck !== undefined, "the payee guard ran");
});

test("a governance change asks for its id typed even when its decode gives no reason to (the page, not the decode, forces it)", async () => {
  // A plain transfer decodes to a payment: no rule, signer or power line, no critical warning. Only
  // `governScreen` can make its confirmation a typed one.
  const plain = proposalOfCalls(
    [
      {
        contract: C.nativeAsset,
        function: "transfer",
        args: [
          new Address(ACCOUNT).toScVal(),
          new Address(PAYEE).toScVal(),
          xdr.ScVal.scvI128(
            new xdr.Int128Parts({
              hi: xdr.Int64.fromString("0"),
              lo: xdr.Uint64.fromString("10000000"),
            }),
          ),
        ],
      },
    ],
    [0],
  );
  // Every chunk has run, so nothing is read from the network and the treasury's state cannot fail.
  const ran = {
    ...plain,
    chunks: plain.chunks.map((c) => ({ ...c, state: "executed" as const })),
  };
  const screen = await governScreen(app, ran, "abc123def456", []);
  assert.deepEqual(screen.plan.reasons, [], "the decode itself gives no reason to type the id");
  assert.equal(screen.plan.kind, "type-id");
});
