import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, Keypair, StrKey, xdr } from "@stellar/stellar-sdk";
import { assembleProposal, type SmartCall } from "../accounts/proposal.js";
import type { PolicyView, RuleView } from "../accounts/rules.js";
import { delegatedSigner } from "../accounts/signers.js";
import { TESTNET_POLICIES } from "../accounts/template.js";
import { planSmartGovernance, smartGovernCalls } from "../govern/smart.js";
import { TESTNET } from "../network.js";
import { STANDING_ORDER_WASM_HASH } from "../orders/pin.js";
import { TESTNET_CONTRACTS as C } from "../testnet-contracts.js";
import { checkTypedId, checkTypedTail, confirmationPlan, TYPED_TAIL } from "./confirm.js";
import { confirmScreen } from "./confirm-screen.js";
import { createClassicPayout } from "./create.js";
import { openProposal } from "./lifecycle.js";
import { newProposal } from "./model.js";

type Decodes = Parameters<typeof confirmationPlan>[0]["decodes"];

const decode = (lines: string[] = [], warnings: [string, string][] = []): Decodes =>
  [
    {
      lines: lines.map((kind) => ({ kind })),
      warnings: warnings.map(([code, severity]) => ({ code, severity })),
    },
  ] as unknown as Decodes;

const TOKEN = "abc123def456";

test("a plain payout asks for a yes and nothing else", () => {
  const plan = confirmationPlan({ token: TOKEN, decodes: decode(["payment"]) });
  assert.deepEqual(plan, {
    kind: "yes-no",
    token: TOKEN,
    reasons: [],
    warnings: [],
    firstPayees: [],
    typedTail: TYPED_TAIL,
  });
});

test("governance, power, a critical warning, an unread state and the caller's reasons need the id typed", () => {
  assert.equal(confirmationPlan({ token: TOKEN, decodes: decode(["governance"]) }).kind, "type-id");
  const power = confirmationPlan({ token: TOKEN, decodes: decode(["power"]) });
  assert.deepEqual(power.reasons, ["it can move any amount or replace code"]);
  const critical = confirmationPlan({
    token: TOKEN,
    decodes: decode([], [["payout-under-unlimited-rule", "critical"]]),
  });
  assert.equal(critical.kind, "type-id");
  assert.deepEqual(critical.reasons, ["critical warning: payout-under-unlimited-rule"]);
  const unread = confirmationPlan({ token: TOKEN, decodes: decode(), stateFailed: true });
  assert.equal(unread.kind, "type-id");
  assert.match(unread.reasons[0] ?? "", /live state could not be read/);
  assert.equal(
    confirmationPlan({ token: TOKEN, decodes: decode(), reasons: ["execute sends money"] }).kind,
    "type-id",
  );
  assert.equal(
    confirmationPlan({ token: TOKEN, decodes: decode(), alwaysTyped: true }).kind,
    "type-id",
  );
});

test("a warning is listed and does not by itself make the id typed; first payees are listed once", () => {
  const plan = confirmationPlan({
    token: TOKEN,
    decodes: decode(["payment"], [["single-approval", "warning"]]),
    firstPayees: ["GA", "GB", "GA"],
  });
  assert.equal(plan.kind, "yes-no");
  assert.deepEqual(plan.warnings, ["single-approval"]);
  assert.deepEqual(plan.firstPayees, ["GA", "GB"]);
});

test("the typed id and the typed end of an address are checked exactly", () => {
  const plan = confirmationPlan({ token: TOKEN, decodes: decode() });
  assert.ok(checkTypedId(plan, TOKEN));
  assert.ok(checkTypedId(plan, `  ${TOKEN}\n`));
  assert.ok(!checkTypedId(plan, TOKEN.slice(0, -1)));
  assert.ok(!checkTypedId(plan, ""));
  const address = Keypair.random().publicKey();
  assert.ok(checkTypedTail(address, address.slice(-TYPED_TAIL)));
  assert.ok(checkTypedTail(address, ` ${address.slice(-TYPED_TAIL)} `));
  assert.ok(!checkTypedTail(address, address.slice(-TYPED_TAIL + 1)));
  assert.ok(!checkTypedTail(address, address.slice(0, TYPED_TAIL)));
});

const NOW = 1_800_000_000;
const payout = (to: string) =>
  openProposal(
    createClassicPayout({
      account: Keypair.random().publicKey(),
      creator: Keypair.random().publicKey(),
      accountSequence: "100",
      lines: [{ to, amount: "5" }],
      networkPassphrase: TESTNET.passphrase,
      network: "testnet",
      now: NOW,
    }),
    NOW,
  );

const noPool = (): never => {
  throw new Error("no pool here");
};

test("the confirm screen asks for the last characters of a payee the treasury never paid, and says what it could not read", async () => {
  const to = Keypair.random().publicKey();
  const screen = await confirmScreen(undefined, noPool, TESTNET, payout(to), { payees: {} });
  assert.equal(screen.view.chunks.length, 1);
  assert.deepEqual(screen.plan.firstPayees, [to]);
  assert.equal(screen.plan.kind, "yes-no");
  assert.ok(screen.payeeCheck?.unavailable.some((u) => /dust guard unavailable/.test(u)));
  const withoutGuard = await confirmScreen(undefined, noPool, TESTNET, payout(to));
  assert.equal(withoutGuard.payeeCheck, undefined);
  assert.deepEqual(withoutGuard.plan.firstPayees, []);
  const exec = await confirmScreen(undefined, noPool, TESTNET, payout(to), { alwaysTyped: true });
  assert.equal(exec.plan.kind, "type-id");
});

test("a look-alike of a payee already paid makes the proposal id typed", async () => {
  const to = Keypair.random().publicKey();
  const known = `${to.slice(0, 8)}${to.slice(8, -8).split("").reverse().join("")}${to.slice(-8)}`;
  const screen = await confirmScreen(undefined, noPool, TESTNET, payout(to), {
    payees: {
      book: { label: "the browser's own list", known: [{ address: known, source: "book" }] },
    },
  });
  assert.equal(screen.payeeCheck?.critical.length, 1);
  assert.equal(screen.plan.kind, "type-id");
  assert.deepEqual(screen.plan.reasons, ["critical payee finding: lookalike"]);
});

// ---------------------------------------------------------------- a standing order's payee

const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 1));
const POLICY = StrKey.encodeContract(Buffer.alloc(32, 7));
const team = [1, 2, 3, 4].map((n) =>
  delegatedSigner(StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n))),
);
const thr = (n: number): PolicyView => ({
  address: TESTNET_POLICIES.threshold,
  kind: "threshold",
  threshold: n,
});
const rules: RuleView[] = [
  {
    id: 1,
    name: "governance",
    scope: { kind: "call", contract: ACCOUNT },
    validUntil: null,
    signers: team,
    policies: [thr(3)],
  },
];

/** A proposal that creates an order paying `payee`, built the way the planner builds it. */
function orderProposal(payee: string) {
  const plan = planSmartGovernance({
    account: ACCOUNT,
    state: {
      ledger: 1_000_000,
      closeTime: NOW,
      wasmHash: C.accountWasmHash,
      rules,
      wasmHashes: { [POLICY]: STANDING_ORDER_WASM_HASH },
    },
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
          firstDue: BigInt(NOW) + 7n * 86_400n,
        },
        validUntil: null,
      },
    ],
    maxEntryTtl: 3_110_400,
    units: {},
  });
  const { calls, ruleIds } = smartGovernCalls(plan, new Map());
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
      createdAt: NOW,
      chunks: chunks.map((c) => c.signable),
    }),
    NOW,
  );
}

test("a standing order's payee goes through the same first-payee, look-alike and typed confirmation as a payout's", async () => {
  const to = Keypair.random().publicKey();
  const screen = await confirmScreen(undefined, noPool, TESTNET, orderProposal(to), { payees: {} });
  assert.deepEqual(screen.plan.firstPayees, [to]);
  const known = `${to.slice(0, 8)}${to.slice(8, -8).split("").reverse().join("")}${to.slice(-8)}`;
  const lookalike = await confirmScreen(undefined, noPool, TESTNET, orderProposal(to), {
    payees: {
      book: { label: "the browser's own list", known: [{ address: known, source: "book" }] },
    },
  });
  assert.equal(lookalike.payeeCheck?.critical.length, 1);
  assert.equal(lookalike.plan.kind, "type-id");
  assert.ok(lookalike.plan.reasons.includes("critical payee finding: lookalike"));
  // A payee the treasury has paid before is not asked for again, as for a payout.
  const paidBefore = await confirmScreen(undefined, noPool, TESTNET, orderProposal(to), {
    payees: {
      book: { label: "the browser's own list", known: [{ address: to, source: "book" }] },
    },
  });
  assert.deepEqual(paidBefore.plan.firstPayees, []);
  assert.equal(paidBefore.payeeCheck?.findings.length, 0);
});

test("a call the decode cannot read needs the proposal id typed, like any critical finding", () => {
  const plan = confirmationPlan({
    token: TOKEN,
    decodes: decode(["other"], [["unrecognized-call", "critical"]]),
  });
  assert.equal(plan.kind, "type-id");
  assert.deepEqual(plan.reasons, ["critical warning: unrecognized-call"]);
});
