import assert from "node:assert/strict";
import { test } from "node:test";
import { StrKey } from "@stellar/stellar-sdk";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import { buildCreatePlan, type CreateInput, type PlanSigner, planBody } from "./create-plan.js";
import { resumeSummary, resumeText } from "./create-resume.js";
import { ed25519Signer } from "./signers.js";

const gAddress = (n: number): string => StrKey.encodeEd25519PublicKey(Buffer.alloc(32, n));
const key = (n: number, here: boolean): PlanSigner => ({
  ref: ed25519Signer(TESTNET_CONTRACTS.ed25519Verifier, Buffer.alloc(32, n)),
  label: gAddress(n),
  address: gAddress(n),
  ...(here ? { keyName: `k${n}` } : {}),
});
const input = (here: number): CreateInput => ({
  name: "grants",
  network: "testnet",
  signers: [key(1, here > 0), key(2, here > 1), key(3, here > 2)],
  tokens: [
    { contract: TESTNET_CONTRACTS.nativeAsset, label: "XLM", decimals: 7, limit: 10_000_000n },
  ],
  deployer: { address: gAddress(9), disposable: true },
});

test("the plan says in each mode what the paying key is: never a signer when the team holds rule 0, the holder of rule 0 until removed in a handover", () => {
  const full = planBody(buildCreatePlan(input(3)));
  assert.match(full, /is never a signer/);
  const handover = planBody(buildCreatePlan(input(0)));
  assert.doesNotMatch(handover, /is never a signer/);
  assert.match(handover, /not one of your team's signers/);
  assert.match(handover, /alone holds that rule/);
});

test("a creation left with some rules says what is done and left, and how many prompts the rest needs", () => {
  const plan = buildCreatePlan(input(3));
  const state = {
    kind: "unfinished" as const,
    holder: "team" as const,
    done: ["governance"],
    left: ["payout XLM"],
  };
  const summary = resumeSummary(plan, state);
  assert.equal(summary.steps, 3, "one rule, the proof and the removal");
  assert.equal(summary.prompts, 3 * plan.signing.length);
  assert.ok(summary.lines.includes('The rule "governance" is added.'));
  assert.ok(summary.lines.includes('The rule "payout XLM" still has to be added.'));
  assert.equal(summary.blocked, undefined);
  const said = resumeText(plan, "C".padEnd(56, "A"), summary);
  assert.match(said.text, /nothing is deployed again/);
  assert.doesNotMatch(said.text, new RegExp(gAddress(9)), "the new paying key does not exist yet");
  assert.equal(said.token, resumeText(plan, "C".padEnd(56, "A"), summary).token);
});

test("a creation the page cannot carry on says why in one sentence", () => {
  const handoverPlan = buildCreatePlan(input(0));
  const none = resumeSummary(handoverPlan, {
    kind: "unfinished",
    holder: "team",
    done: [],
    left: ["governance", "payout XLM"],
  });
  assert.match(none.blocked ?? "", /cannot approve the remaining steps/);
  const lost = resumeSummary(handoverPlan, {
    kind: "unfinished",
    holder: "creator",
    done: ["governance"],
    left: ["payout XLM"],
  });
  assert.match(lost.blocked ?? "", /thrown away with the page/);
  const waiting = resumeSummary(handoverPlan, {
    kind: "unfinished",
    holder: "creator",
    done: ["governance", "payout XLM"],
    left: [],
  });
  assert.equal(waiting.blocked, undefined);
  assert.equal(waiting.prompts, 0);
});
