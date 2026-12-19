import assert from "node:assert/strict";
import { test } from "node:test";
import {
  TESTNET_CONTRACTS as C,
  ed25519Signer,
  planSmartGovernance,
  type RuleView,
  type SmartState,
} from "@motion-carried/core";
import { StrKey } from "@stellar/stellar-sdk";
import { UsageError } from "../args.js";
import type { Io } from "../io.js";
import { run } from "../main.js";
import { changeIdOf, ruleByToken, thresholdOps, wholeTeamRules } from "./govern.js";

const raw = (n: number): Uint8Array => new Uint8Array(32).fill(n);
const ACCOUNT = StrKey.encodeContract(raw(1));
const signer = (n: number) => ed25519Signer(C.ed25519Verifier, raw(n));
const rule = (
  id: number,
  name: string,
  scope: RuleView["scope"],
  who: number[],
  threshold: number,
): RuleView => ({
  id,
  name,
  scope,
  validUntil: null,
  signers: who.map(signer),
  signerIds: who,
  policies: [{ address: C.thresholdPolicy, kind: "threshold", threshold, policyId: 0 }],
});
const rules: RuleView[] = [
  rule(0, "multisig", { kind: "default" }, [9], 1),
  rule(1, "governance", { kind: "call", contract: ACCOUNT }, [1, 2, 3], 3),
  rule(2, "payout XLM", { kind: "call", contract: C.nativeAsset }, [1, 2, 3], 2),
  rule(3, "audit", { kind: "call", contract: StrKey.encodeContract(raw(5)) }, [1, 2], 2),
  rule(4, "payout XLM", { kind: "call", contract: StrKey.encodeContract(raw(6)) }, [1, 2, 3], 2),
];

function fakeIo(): { io: Io; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      out: (t) => void out.push(t),
      err: (t) => void err.push(t),
      terminal: undefined,
      stdinLine: async () => {
        throw new Error("no stdin");
      },
    },
  };
}

test("a rule is named by number or by name, and an unknown or ambiguous one is refused", () => {
  assert.equal(ruleByToken(rules, "1").name, "governance");
  assert.equal(ruleByToken(rules, "governance").id, 1);
  assert.throws(() => ruleByToken(rules, "9"), /no rule 9/);
  assert.throws(() => ruleByToken(rules, "nope"), /no rule named "nope".*1 "governance"/);
  assert.throws(() => ruleByToken(rules, "payout XLM"), /More than one rule is named/);
});

test("--threshold takes RULE=N and refuses anything else", () => {
  assert.deepEqual(thresholdOps(rules, ["governance=2", "2=3"]), [
    { kind: "set-threshold", ruleId: 1, threshold: 2 },
    { kind: "set-threshold", ruleId: 2, threshold: 3 },
  ]);
  assert.throws(() => thresholdOps(rules, ["governance"]), UsageError);
  assert.throws(() => thresholdOps(rules, ["governance=two"]), /not RULE=N/);
  assert.deepEqual(thresholdOps(rules, undefined), []);
});

test("the default rules for a new signer are those that carry the whole team, and the setup rule is never one", () => {
  const ids = wholeTeamRules(rules, ACCOUNT).map((r) => r.id);
  assert.deepEqual(ids, [1, 2, 4]);
  // Rule 3 has only two of the three team members and rule 0 is the setup rule.
  assert.ok(!ids.includes(3));
  assert.ok(!ids.includes(0));
});

test("the change id is the same for the same change and differs when the change does", () => {
  const state: SmartState = { ledger: 5_000_000, wasmHash: C.accountWasmHash, rules };
  const a = planSmartGovernance({
    account: ACCOUNT,
    state,
    ops: [{ kind: "add-signer", ruleId: 2, signers: [signer(7)] }],
  });
  const same = planSmartGovernance({
    account: ACCOUNT,
    state,
    ops: [{ kind: "add-signer", ruleId: 2, signers: [signer(7)] }],
  });
  const other = planSmartGovernance({
    account: ACCOUNT,
    state,
    ops: [{ kind: "add-signer", ruleId: 2, signers: [signer(8)] }],
  });
  assert.match(changeIdOf(a), /^[0-9a-f]{12}$/);
  assert.equal(changeIdOf(a), changeIdOf(same));
  assert.notEqual(changeIdOf(a), changeIdOf(other));
});

test("every govern command is listed in help and refuses what it cannot do before reading anything", async () => {
  const h = fakeIo();
  assert.equal(await run(["help"], h.io), 0);
  const text = h.out.join("");
  for (const c of [
    "govern add-signer",
    "govern remove-signer",
    "govern threshold",
    "govern limit",
    "govern expiry",
    "govern remove-rule",
  ]) {
    assert.ok(text.includes(c), c);
  }
  const noTreasury = fakeIo();
  assert.equal(await run(["govern", "threshold", "--rule", "1", "--to", "2"], noTreasury.io), 2);
  const mainnet = fakeIo();
  assert.equal(
    await run(
      ["govern", "remove-rule", ACCOUNT, "--rule", "0", "--network", "mainnet"],
      mainnet.io,
    ),
    2,
  );
  assert.match(mainnet.err.join("") + mainnet.out.join(""), /test network only/);
  const classic = fakeIo();
  assert.equal(
    await run(
      ["govern", "threshold", StrKey.encodeEd25519PublicKey(raw(2)), "--to", "2"],
      classic.io,
    ),
    2,
  );
});
