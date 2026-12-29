import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import {
  composeExpiry,
  composeLimit,
  composeRemoveRule,
  composeThreshold,
  thresholdOps,
} from "./govern/compose.js";
import { defaultGovernLabel, readableGovernLabel } from "./govern/draft.js";
import {
  composeOrderCancel,
  composeOrderCreate,
  type OrderReads,
  orderTokenOf,
} from "./orders/compose.js";
import { InputRefused } from "./refused.js";
import { TESTNET_CONTRACTS } from "./testnet-contracts.js";
import { inputName, say } from "./vocabulary.js";

const FLAG = /(^|\s)--[a-z]/;

const reads: OrderReads = {
  policiesReadable: async () => undefined,
  decimalsOf: async () => 7,
  policyOf: async () => "C".padEnd(56, "A"),
};
const run = { rules: [], state: { ledger: 1000, closeTime: 1_800_000_000 } };
const payee = Keypair.random().publicKey();
const amount = (text: string): bigint => BigInt(text) * 10_000_000n;

/** The sentence a refusal says, for a call that must refuse. */
async function refusal(call: () => unknown): Promise<string> {
  try {
    await call();
  } catch (e) {
    assert.ok(e instanceof InputRefused, `a plain refusal, not ${String(e)}`);
    return e.message;
  }
  throw new Error("it did not refuse");
}

test("the command line's sentences are the ones it always printed, and a page's never name a flag", async () => {
  const complete = {
    token: "native",
    to: payee,
    amount: "5",
    every: "30d",
    payments: 3,
    first: "2027-01-03",
  };
  const cases: { said: () => Promise<string>; commandLine: string }[] = [
    {
      said: () => refusal(() => orderTokenOf(undefined, "web")),
      commandLine: "Name the token with --token native or --token C... (a token contract).",
    },
  ];
  for (const c of cases) {
    const web = await c.said();
    assert.doesNotMatch(web, FLAG, web);
    assert.notEqual(web, c.commandLine);
  }
  assert.equal(
    await refusal(() => orderTokenOf(undefined)),
    "Name the token with --token native or --token C... (a token contract).",
  );
  const missing: { without: keyof typeof complete; commandLine: string }[] = [
    { without: "to", commandLine: "Name the payee with --to G... (or a C or M address)." },
    {
      without: "amount",
      commandLine: "Say each payment's amount with --amount AMOUNT (whole units).",
    },
    {
      without: "every",
      commandLine: "Say the time between payments with --every, for example --every 30d.",
    },
    { without: "payments", commandLine: "Say how many payments with --payments N." },
    {
      without: "first",
      commandLine:
        "Give exactly one of --first DATE and --first-in TIME: when the first payment is due.",
    },
  ];
  for (const m of missing) {
    const input = { ...complete, [m.without]: undefined } as never;
    const cli = await refusal(() => composeOrderCreate(reads, run, input, amount));
    assert.equal(cli, m.commandLine);
    const web = await refusal(() =>
      composeOrderCreate(reads, run, input, amount, undefined, "web"),
    );
    assert.doesNotMatch(web, FLAG, web);
    assert.ok(web.length > 10);
  }
  const both = { ...complete, endsDays: 3, endsLedger: 9 } as never;
  assert.equal(
    await refusal(() => composeOrderCreate(reads, run, both, amount)),
    "Give only one of --ends-days and --ends-ledger.",
  );
  assert.doesNotMatch(
    await refusal(() => composeOrderCreate(reads, run, both, amount, undefined, "web")),
    FLAG,
  );
});

test("a time typed wrongly is named by the flag on the command line and by the field on a page", async () => {
  const input = {
    token: "native",
    to: payee,
    amount: "5",
    every: "often",
    payments: 3,
    first: "2027-01-03",
  };
  const cli = await refusal(() => composeOrderCreate(reads, run, input, amount));
  assert.match(cli, /^--every: "often" is not a length of time/);
  const web = await refusal(() => composeOrderCreate(reads, run, input, amount, undefined, "web"));
  assert.match(web, /^Least time between two payments: "often" is not a length of time/);
  assert.doesNotMatch(web, FLAG);
  const firstIn = { ...input, every: "30d", first: undefined, firstIn: "soon" } as never;
  assert.match(
    await refusal(() => composeOrderCreate(reads, run, firstIn, amount)),
    /^--first-in: /,
  );
  assert.doesNotMatch(
    await refusal(() => composeOrderCreate(reads, run, firstIn, amount, undefined, "web")),
    FLAG,
  );
});

test("the note that a first time was counted from now names the flag for the command line and nothing but the date for a page", async () => {
  const notes: string[] = [];
  const input = {
    token: "native",
    to: payee,
    amount: "5",
    every: "30d",
    payments: 3,
    firstIn: "7d",
  };
  await composeOrderCreate(reads, run, input, amount, (n) => notes.push(n));
  await composeOrderCreate(reads, run, input, amount, (n) => notes.push(n), "web");
  assert.match(
    notes[0] ?? "",
    /^--first-in was counted from the network's clock now: .* --expect, run it again with --first /,
  );
  assert.match(
    notes[1] ?? "",
    /^The first payment's time was counted from the network's clock now: it is due /,
  );
  assert.doesNotMatch(notes[1] ?? "", FLAG);
});

test("the governance composers say the same thing in both vocabularies, and a page's words name no flag", async () => {
  const rules = [] as never;
  const cases: { cli: () => unknown; web: () => unknown; commandLine: string }[] = [
    {
      cli: () => composeThreshold({ rules, ruleTokens: ["1"] }),
      web: () => composeThreshold({ rules, ruleTokens: ["1"], vocabulary: "web" }),
      commandLine: "Say the new number of approvals with --to N.",
    },
    {
      cli: () => composeRemoveRule({ rules }),
      web: () => composeRemoveRule({ rules, vocabulary: "web" }),
      commandLine: "Name the rule with --rule NAME_OR_ID.",
    },
    {
      cli: () => composeExpiry({ rules, ledger: 1, ruleTokens: ["1"] }),
      web: () => composeExpiry({ rules, ledger: 1, ruleTokens: ["1"], vocabulary: "web" }),
      commandLine: "Give exactly one of --until-days N, --until-ledger N or --none.",
    },
    {
      cli: () => thresholdOps(rules, ["nonsense"]),
      web: () => thresholdOps(rules, ["nonsense"], "web"),
      commandLine:
        '"nonsense" is not RULE=N: write the rule (a name or number) and the approvals it needs after the change, for example --threshold governance=3.',
    },
    {
      cli: () =>
        composeLimit({
          rules,
          ruleTokens: ["1"],
          decimalsOf: async () => 7,
          parseAmount: () => 0n,
        }),
      web: () =>
        composeLimit({
          rules,
          ruleTokens: ["1"],
          decimalsOf: async () => 7,
          parseAmount: () => 0n,
          vocabulary: "web",
        }),
      commandLine: "Say the new limit with --amount AMOUNT (whole units).",
    },
    {
      cli: () => composeOrderCancel(rules, undefined),
      web: () => composeOrderCancel(rules, undefined, "web"),
      commandLine: "Name the order's rule with --rule NAME_OR_ID.",
    },
  ];
  for (const c of cases) {
    assert.equal(await refusal(c.cli), c.commandLine);
    const web = await refusal(c.web);
    assert.doesNotMatch(web, FLAG, web);
    assert.ok(web.length > 8);
  }
});

test("a proposal's default label reads as a standing order with its terms, or a limit in token units, and the command line's label is unchanged", async () => {
  const native = TESTNET_CONTRACTS.nativeAsset;
  const order = {
    kind: "add-order",
    ruleId: -1,
    token: native,
    policy: "C".padEnd(56, "A"),
    name: "rent",
    terms: { payee, amount: 15_000_000n, periodSeconds: 2_592_000n, payments: 3, firstDue: 1n },
    validUntil: null,
  };
  const orderPlan = { steps: [{ op: order }], before: [], after: [] } as never;
  assert.equal(
    readableGovernLabel("order-create", orderPlan),
    `Standing order: 1.5 XLM to ${payee.slice(0, 6)}...${payee.slice(-6)} every 30 days, 3 payments`,
  );
  const limitPlan = {
    steps: [{ op: { kind: "set-limit", ruleId: 2, limit: 3_000_000_000n } }],
    before: [{ id: 2, name: "payout XLM", scope: { kind: "call", contract: native } }],
    after: [],
  } as never;
  assert.equal(
    readableGovernLabel("limit", limitPlan),
    'Spending limit of rule 2 "payout XLM": 300 XLM per period',
  );
  const two = { steps: [{ op: order }, { op: order }], before: [], after: [] } as never;
  assert.equal(readableGovernLabel("order-create", two), "order create (2 calls)");
  assert.equal(defaultGovernLabel("order-create", orderPlan), "order create (1 call)");
});

test("the page's name of an input is a field, the command line's is the flag, and an unknown flag stays as it is", () => {
  assert.equal(inputName("command-line", "--every"), "--every");
  assert.equal(inputName("web", "--every"), "Least time between two payments");
  assert.equal(inputName("web", "--unheard-of"), "--unheard-of");
  assert.equal(say("command-line", "a", "b"), "a");
  assert.equal(say("web", "a", "b"), "b");
});
