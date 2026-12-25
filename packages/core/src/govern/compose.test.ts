import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import type { PolicyView, RuleView } from "../accounts/rules.js";
import { ed25519Signer, type SignerRef, signerId } from "../accounts/signers.js";
import type { SmartState } from "../proposals/revalidate.js";
import { InputRefused } from "../refused.js";
import { TESTNET_CONTRACTS as C } from "../testnet-contracts.js";
import {
  changeIdOf,
  composeAddSigner,
  composeExpiry,
  composeLimit,
  composeRemoveRule,
  composeRemoveSigner,
  composeThreshold,
  ruleByToken,
  rulesFrom,
  signerLabeller,
  thresholdOps,
  wholeTeamRules,
} from "./compose.js";
import { planSmartGovernance } from "./smart.js";

const raw = (n: number): Uint8Array => new Uint8Array(32).fill(n);
const ACCOUNT = StrKey.encodeContract(raw(1));
const person = (n: number): SignerRef => ed25519Signer(C.ed25519Verifier, raw(n));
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
  rule(0, "multisig", { kind: "default" }, [9], 1),
  rule(1, "governance", { kind: "call", contract: ACCOUNT }, [1, 2, 3], 3),
  rule(2, "payout XLM", { kind: "call", contract: C.nativeAsset }, [1, 2, 3], 2),
];
const refused = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof InputRefused, String(e));
    return e.message;
  }
  return assert.fail("expected a refusal");
};

test("a rule is named by number or name, and an unknown one is refused in a sentence", () => {
  assert.equal(ruleByToken(rules, "1").name, "governance");
  assert.equal(ruleByToken(rules, "payout XLM").id, 2);
  assert.match(
    refused(() => ruleByToken(rules, "7")),
    /no rule 7/,
  );
  assert.match(
    refused(() => ruleByToken(rules, "nope")),
    /no rule named "nope"/,
  );
  assert.equal(rulesFrom(rules, undefined), undefined);
  assert.deepEqual(
    rulesFrom(rules, ["1", "governance"])?.map((r) => r.id),
    [1],
  );
});

test("the change composers build the operations the command line names", () => {
  assert.deepEqual(composeThreshold({ rules, ruleTokens: ["payout XLM"], to: 3 }), [
    { kind: "set-threshold", ruleId: 2, threshold: 3 },
  ]);
  assert.match(
    refused(() => composeThreshold({ rules, ruleTokens: ["1"] })),
    /--to N/,
  );
  assert.match(
    refused(() => composeThreshold({ rules, to: 2 })),
    /Name the rule/,
  );
  assert.deepEqual(composeRemoveRule({ rules, ruleTokens: ["0"] }), [
    { kind: "remove-rule", ruleId: 0 },
  ]);
  assert.deepEqual(composeExpiry({ rules, ledger: 100, ruleTokens: ["1"], none: true }), [
    { kind: "set-expiry", ruleId: 1, ledger: null },
  ]);
  assert.deepEqual(composeExpiry({ rules, ledger: 100, ruleTokens: ["1"], untilDays: 2 }), [
    { kind: "set-expiry", ruleId: 1, ledger: 100 + 2 * 17_280 },
  ]);
  assert.match(
    refused(() => composeExpiry({ rules, ledger: 1, ruleTokens: ["1"] })),
    /exactly one/,
  );
  assert.deepEqual(thresholdOps(rules, ["governance=2"]), [
    { kind: "set-threshold", ruleId: 1, threshold: 2 },
  ]);
  assert.match(
    refused(() => thresholdOps(rules, ["governance"])),
    /is not RULE=N/,
  );
});

test("adding and removing a signer name the team's rules, and refuse a signer that is nowhere", () => {
  assert.deepEqual(
    wholeTeamRules(rules, ACCOUNT).map((r) => r.id),
    [1, 2],
  );
  const added = composeAddSigner({
    rules,
    treasury: ACCOUNT,
    signers: [person(4)],
    thresholds: ["governance=3"],
  });
  assert.deepEqual(
    added.map((o) => o.kind),
    ["add-signer", "add-signer", "set-threshold"],
  );
  const removed = composeRemoveSigner({ rules, signers: [person(3)], ruleTokens: ["2"] });
  assert.deepEqual(
    removed.map((o) => o.ruleId),
    [2],
  );
  assert.match(
    refused(() => composeRemoveSigner({ rules, signers: [person(8)] })),
    /not on any rule/,
  );
});

test("a limit is written in the token's own decimals, and a token that reports none is refused", async () => {
  const ops = await composeLimit({
    rules,
    ruleTokens: ["payout XLM"],
    amount: "12.5",
    decimalsOf: async () => 7,
    parseAmount: (t, d) => BigInt(Math.round(Number(t) * 10 ** d)),
  });
  assert.deepEqual(ops, [{ kind: "set-limit", ruleId: 2, limit: 125_000_000n }]);
  await assert.rejects(
    composeLimit({
      rules,
      ruleTokens: ["payout XLM"],
      amount: "1",
      decimalsOf: async () => undefined,
      parseAmount: () => 0n,
    }),
    /did not report its decimals/,
  );
});

test("the change id is a digest of the treasury and its calls, the same on every machine", () => {
  const state: SmartState = { ledger: 5_000_000, wasmHash: C.accountWasmHash, rules };
  const label = signerLabeller(new Map(), new Map());
  const plan = planSmartGovernance(
    {
      account: ACCOUNT,
      state,
      ops: composeThreshold({ rules, ruleTokens: ["payout XLM"], to: 3 }),
    },
    label,
  );
  const id = changeIdOf(plan);
  assert.match(id, /^[0-9a-f]{12}$/);
  const text = JSON.stringify(
    { account: plan.account, via: plan.via, steps: plan.steps.map((s) => [s.summary, s.effects]) },
    (_k, v: unknown) =>
      typeof v === "bigint"
        ? v.toString()
        : v instanceof Uint8Array
          ? Buffer.from(v).toString("hex")
          : v,
  );
  assert.equal(id, createHash("sha256").update(text).digest("hex").slice(0, 12));
});

test("a signer is written with the name a person has for it, else in full", () => {
  const s = person(5);
  const plainLabel = signerLabeller(new Map(), new Map())(s);
  assert.doesNotMatch(plainLabel, /^alice /);
  const named = signerLabeller(new Map(), new Map([[signerId(s), "alice"]]))(s);
  assert.match(named, /^alice /);
});
