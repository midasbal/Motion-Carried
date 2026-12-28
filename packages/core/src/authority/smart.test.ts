import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import type { PolicyView, RuleView } from "../accounts/rules.js";
import {
  delegatedSigner,
  ed25519Signer,
  externalSigner,
  type SignerRef,
  signerId,
} from "../accounts/signers.js";
import { planSmartGovernance } from "../govern/smart.js";
import type { SmartState } from "../proposals/revalidate.js";
import { TESTNET_CONTRACTS as C } from "../testnet-contracts.js";
import { drillEachKey, drillLoss } from "./drill.js";
import type { AuthorityInput } from "./map.js";
import { buildAuthorityMap } from "./map.js";
import { WEIGHTED_NOTE } from "./smart.js";
import type { AuthorityCapability, AuthorityMap } from "./types.js";

const raw = (n: number): Uint8Array => new Uint8Array(32).fill(n);
const ACCOUNT = StrKey.encodeContract(raw(1));
const TOKEN = C.nativeAsset;
const OTHER = StrKey.encodeContract(raw(2));
const BATCH = StrKey.encodeContract(raw(3));
const LEDGER = 5_000_000;
const pub = (n: number): Uint8Array =>
  Keypair.fromRawEd25519Seed(Buffer.from(raw(100 + n))).rawPublicKey();
const person = (n: number): SignerRef => ed25519Signer(C.ed25519Verifier, pub(n));
const thr = (n: number): PolicyView => ({
  address: C.thresholdPolicy,
  kind: "threshold",
  threshold: n,
  policyId: 0,
});
const lim = (n: bigint): PolicyView => ({
  address: C.spendingLimitPolicy,
  kind: "spending-limit",
  limit: n,
  periodLedgers: 17_280,
  policyId: 1,
});
const weighted = (threshold: number, who: SignerRef[], weights: number[]): PolicyView => ({
  address: C.weightedThresholdPolicy,
  kind: "weighted-threshold",
  threshold,
  weights: who.map((signer, i) => ({ signer, weight: weights[i] as number })),
});
const strange: PolicyView = { address: StrKey.encodeContract(raw(9)), kind: "unknown" };

function rule(
  id: number,
  name: string,
  scope: RuleView["scope"],
  who: SignerRef[],
  policies: PolicyView[],
  validUntil: number | null = null,
): RuleView {
  return { id, name, scope, validUntil, signers: who, signerIds: who.map((_, i) => i), policies };
}
const team = (...n: number[]): SignerRef[] => n.map(person);
const gov = (who = team(1, 2, 3), t = 2, until: number | null = null): RuleView =>
  rule(1, "governance", { kind: "call", contract: ACCOUNT }, who, [thr(t)], until);
const pay = (who = team(1, 2, 3), t = 2): RuleView =>
  rule(2, "payout XLM", { kind: "call", contract: TOKEN }, who, [thr(t), lim(2_000_000_000n)]);

const state = (rules: RuleView[]): SmartState => ({
  ledger: LEDGER,
  wasmHash: C.accountWasmHash,
  rules,
  units: { [TOKEN]: { symbol: "XLM", decimals: 7 } },
});
const input = (rules: RuleView[], extra: { batchContracts?: string[] } = {}): AuthorityInput => ({
  kind: "smart",
  account: ACCOUNT,
  state: state(rules),
  label: (s) => `key-${signerId(s).slice(-4)}`,
  ...extra,
});
const mapOf = (rules: RuleView[], extra = {}): AuthorityMap =>
  buildAuthorityMap(input(rules, extra));
const cap = (m: AuthorityMap, id: string): AuthorityCapability => {
  const found = m.capabilities.find((c) => c.id === id);
  assert.ok(found, `${id} in ${m.capabilities.map((c) => c.id).join(", ")}`);
  return found;
};
const idOf = (n: number): string => signerId(person(n));

// ---------------------------------------------------------------- the map

test("the safe template reads naturally: governance, one capability per token with its limit", () => {
  const m = mapOf([gov(), pay()]);
  assert.deepEqual(
    m.capabilities.map((c) => c.id),
    ["governance", `move:${TOKEN}`],
  );
  const move = cap(m, `move:${TOKEN}`);
  assert.equal(move.fewest, 2);
  assert.equal(move.unlimited, false);
  const route = m.routes.find((r) => r.id === "rule:2");
  assert.equal(route?.limit?.amount, "2000000000");
  assert.equal(route?.limit?.display, "200 XLM");
  assert.equal(route?.limit?.periodLedgers, 17_280);
  assert.equal(route?.scope, `calls to the token contract ${TOKEN}`);
  // The limit lets through only a transfer inside it, and the map says so on that rule alone.
  assert.ok(route?.notes.some((n) => /refused by the limit/.test(n) && /approve/.test(n)));
  assert.ok(
    !(m.routes.find((r) => r.id === "rule:1")?.notes ?? []).some((n) =>
      /refused by the limit/.test(n),
    ),
  );
  assert.equal(cap(m, "governance").groupCount, 3);
  assert.deepEqual(m.aloneKeys, []);
  assert.deepEqual(m.lossStops, []);
});

test("a rule for a token with no limit is unlimited, a batch rule and another contract are told apart", () => {
  const open = rule(2, "payout XLM", { kind: "call", contract: TOKEN }, team(1, 2), [thr(2)]);
  const batch = rule(3, "batch", { kind: "call", contract: BATCH }, team(1, 2), [thr(2)]);
  const other = rule(4, "other", { kind: "call", contract: OTHER }, team(1, 2), [thr(2)]);
  const m = mapOf([gov(), open, batch, other], { batchContracts: [BATCH] });
  assert.equal(cap(m, `move:${TOKEN}`).unlimited, true);
  // No limit, no such sentence: nothing refuses the token's other functions.
  assert.ok(
    !(m.routes.find((r) => r.id === "rule:2")?.notes ?? []).some((n) =>
      /refused by the limit/.test(n),
    ),
  );
  assert.equal(cap(m, `batch:${BATCH}`).kind, "batch");
  assert.equal(cap(m, `call:${OTHER}`).kind, "call-contract");
  assert.match(
    m.routes.find((r) => r.id === "rule:4")?.scope ?? "",
    /do not restrict function names/,
  );
});

test("a Default rule grants every capability, and what it adds is listed", () => {
  const def = rule(0, "setup", { kind: "default" }, team(1), [thr(1)]);
  const m = mapOf([def, pay(), gov()]);
  assert.ok(cap(m, "any-call").possible);
  assert.deepEqual(cap(m, `move:${TOKEN}`).aloneKeys, [idOf(1)]);
  assert.deepEqual(cap(m, "governance").aloneKeys, [idOf(1)]);
  assert.deepEqual(
    [...(m.routes.find((r) => r.id === "rule:0")?.grants ?? [])].sort(),
    [...m.capabilities.map((c) => c.id)].sort(),
  );
});

test("an expired rule grants nothing, and with it gone nobody can change the treasury", () => {
  const m = mapOf([gov(team(1, 2, 3), 2, LEDGER - 1), pay()]);
  const route = m.routes.find((r) => r.id === "rule:1");
  assert.equal(route?.status, "unusable");
  assert.match(route?.why ?? "", /expired at ledger/);
  assert.equal(cap(m, "governance").possible, false);
  assert.equal(cap(m, "governance").fewest, null);
  assert.equal(cap(m, `move:${TOKEN}`).possible, true);
});

test("a policy this product does not know is unknown: never counted, never guessed", () => {
  const odd = rule(3, "payout odd", { kind: "call", contract: TOKEN }, team(4, 5), [
    strange,
    lim(5n),
  ]);
  const m = mapOf([gov(), pay(), odd]);
  const route = m.routes.find((r) => r.id === "rule:3");
  assert.equal(route?.status, "unknown");
  assert.equal(route?.need, null);
  assert.deepEqual(route?.groups, []);
  const move = cap(m, `move:${TOKEN}`);
  assert.equal(move.complete, false);
  assert.equal(move.fewest, 2);
  assert.ok(move.groups.flat().every((id) => id !== idOf(4) && id !== idOf(5)));
  assert.match(m.notes[0] ?? "", /not read/);
  assert.equal(cap(m, "governance").complete, true);
});

test("a weighted policy beside a threshold policy is a mix the product does not read", () => {
  const who = team(1, 2, 3);
  const mixed = rule(2, "mixed", { kind: "call", contract: TOKEN }, who, [
    weighted(2, who, [1, 1, 1]),
    thr(2),
  ]);
  const m = mapOf([gov(), mixed]);
  assert.equal(m.routes.find((r) => r.id === "rule:2")?.status, "unknown");
  assert.match(m.routes.find((r) => r.id === "rule:2")?.why ?? "", /does not read/);
});

test("a weighted rule: a heavy signer acts alone and is needed", () => {
  const who = team(1, 2, 3);
  const w = rule(2, "payout XLM", { kind: "call", contract: TOKEN }, who, [
    weighted(3, who, [3, 1, 1]),
  ]);
  const m = mapOf([gov(), w]);
  const move = cap(m, `move:${TOKEN}`);
  assert.deepEqual(move.aloneKeys, [idOf(1)]);
  assert.deepEqual(move.lossStopsKeys, [idOf(1)]);
  assert.equal(m.routes.find((r) => r.id === "rule:2")?.unit, "weight");
  assert.equal(move.fewest, 1);
  assert.equal(move.groupCount, 1);
});

test("a weighted rule says plainly that this product cannot run it, and an ordinary rule does not", () => {
  const who = team(1, 2, 3);
  const w = rule(2, "payout XLM", { kind: "call", contract: TOKEN }, who, [
    weighted(3, who, [3, 1, 1]),
  ]);
  const m = mapOf([gov(), w, pay()]);
  const notesOf = (id: string): readonly string[] => m.routes.find((r) => r.id === id)?.notes ?? [];
  assert.ok(notesOf("rule:2").includes(WEIGHTED_NOTE), notesOf("rule:2").join(" | "));
  assert.match(WEIGHTED_NOTE, /cannot run/);
  for (const r of m.routes.filter((r) => r.id !== "rule:2")) {
    assert.equal(r.notes.includes(WEIGHTED_NOTE), false, r.id);
  }
});

test("two rules that grant one capability merge their groups", () => {
  const a = rule(2, "payout XLM", { kind: "call", contract: TOKEN }, team(1, 2, 3), [
    thr(2),
    lim(10n),
  ]);
  const b = rule(3, "payout team", { kind: "call", contract: TOKEN }, team(3, 4), [thr(2)]);
  const move = cap(mapOf([gov(), a, b]), `move:${TOKEN}`);
  assert.equal(move.fewest, 2);
  assert.equal(move.groupCount, 4);
  assert.equal(move.unlimited, true, "one of the two rules has no limit");
  assert.equal(move.routes.length, 2);
});

test("one key in two slots of a rule is one person: it can act alone", () => {
  const key = Keypair.fromRawEd25519Seed(Buffer.from(raw(110)));
  const asKey = ed25519Signer(C.ed25519Verifier, key.rawPublicKey());
  const asAccount = delegatedSigner(key.publicKey());
  const p = rule(
    2,
    "payout XLM",
    { kind: "call", contract: TOKEN },
    [asKey, asAccount, person(2)],
    [thr(2)],
  );
  const m = mapOf([gov(), p]);
  const move = cap(m, `move:${TOKEN}`);
  assert.deepEqual([...move.aloneKeys].sort(), [signerId(asKey), signerId(asAccount)].sort());
  const people = m.routes.find((r) => r.id === "rule:2")?.people;
  assert.equal(people?.alone, true);
  assert.equal(people?.shared[0]?.address, key.publicKey());
  assert.equal(
    m.signers.find((s) => s.id === signerId(asAccount))?.note?.includes("not inspected"),
    true,
  );
});

test("a passkey is shown whole and has no address behind it; an unreviewed verifier is flagged", () => {
  const passkey = externalSigner(C.webauthnVerifier, new Uint8Array([4, ...raw(7)]));
  const odd = externalSigner(StrKey.encodeContract(raw(8)), raw(8));
  const m = mapOf([
    rule(2, "payout XLM", { kind: "call", contract: TOKEN }, [passkey, odd], [thr(1)]),
  ]);
  const [p, o] = m.signers;
  assert.equal(p?.kind, "passkey");
  assert.equal(p?.address, undefined);
  assert.equal(o?.kind, "verifier-key");
  assert.match(o?.note ?? "", /not one this product has reviewed/);
});

test("the map is plain data: a JSON round trip changes nothing", () => {
  const m = mapOf([gov(), pay()]);
  assert.deepEqual(JSON.parse(JSON.stringify(m)), m);
});

// ---------------------------------------------------------------- the drill

test("losing one of three: governance remains and the draft is what the planner builds", () => {
  const rules = [gov(), pay()];
  const drill = drillLoss(input(rules), [idOf(1)]);
  assert.equal(drill.recovery.possible, true);
  assert.deepEqual(drill.gone, []);
  assert.equal(drill.draft?.status, "ready");
  const planned = planSmartGovernance(
    {
      account: ACCOUNT,
      state: state(rules),
      via: 1,
      ops: [
        { kind: "remove-signer", ruleId: 1, signer: person(1) },
        { kind: "remove-signer", ruleId: 2, signer: person(1) },
      ],
    },
    (s) => `key-${signerId(s).slice(-4)}`,
  );
  assert.deepEqual(
    drill.draft?.steps,
    planned.steps.map((s) => s.summary),
  );
  assert.deepEqual(drill.draft?.findings, planned.findings);
  assert.equal(drill.draft?.smart?.via, 1);
  assert.equal(drill.draft?.smart?.ops.length, 2);
});

test("a replacement key is added to every rule the lost key sat in", () => {
  const added = Keypair.fromRawEd25519Seed(Buffer.from(raw(120))).publicKey();
  const drill = drillLoss(input([gov(), pay()]), [idOf(1)], { replaceWith: [{ key: added }] });
  assert.deepEqual(
    drill.draft?.smart?.ops.map((o) => `${o.kind}:${o.ruleId}`),
    ["add-signer:1", "remove-signer:1", "add-signer:2", "remove-signer:2"],
  );
  assert.equal(drill.draft?.status, "ready");
  assert.ok(!drill.draft?.notes.join(" ").includes("No replacement key"));
});

test("losing two of three: governance and payouts are gone, said plainly, and nothing is drafted", () => {
  const drill = drillLoss(input([gov(), pay()]), [idOf(1), idOf(2)]);
  assert.equal(drill.recovery.possible, false);
  assert.match(drill.recovery.reason, /cannot be changed again/);
  assert.equal(drill.draft, undefined);
  assert.deepEqual(drill.remains, []);
  assert.match(drill.summary.join(" "), /Nothing can be done with this treasury any more/);
});

test("governance that needs every signer is gone with one key while payouts go on", () => {
  const drill = drillLoss(input([gov(team(1, 2, 3), 3), pay()]), [idOf(3)]);
  assert.equal(drill.recovery.possible, false);
  assert.deepEqual(drill.gone, ["governance"]);
  assert.deepEqual(drill.remains, [`move:${TOKEN}`]);
  assert.match(drill.summary.join(" "), /What still works goes on/);
});

test("a rule the remaining signers could never satisfy is stuck, and lowered only when allowed", () => {
  const rules = [gov(team(1, 2, 3), 2), pay(team(1, 2, 3), 3)];
  const stuck = drillLoss(input(rules), [idOf(1)]);
  assert.equal(stuck.recovery.possible, true);
  assert.match(
    stuck.draft?.notes.join(" ") ?? "",
    /"payout XLM" \(rule 2\): stuck: it needs 3 approvals/,
  );
  assert.deepEqual(
    stuck.draft?.smart?.ops.map((o) => o.ruleId),
    [1],
  );
  const lowered = drillLoss(input(rules), [idOf(1)], { allowLowering: true });
  assert.deepEqual(
    lowered.draft?.smart?.ops.map((o) => `${o.kind}:${o.ruleId}`),
    ["remove-signer:1", "remove-signer:2", "set-threshold:2"],
  );
  assert.equal(lowered.draft?.smart?.ops.at(-1)?.threshold, 2);
});

test("a weighted rule and an unknown policy are not drafted", () => {
  const who = team(1, 2, 3);
  const w = rule(2, "payout XLM", { kind: "call", contract: TOKEN }, who, [
    weighted(2, who, [1, 1, 1]),
  ]);
  const odd = rule(3, "payout odd", { kind: "call", contract: OTHER }, who, [strange]);
  const drill = drillLoss(input([gov(), w, odd]), [idOf(1)]);
  const notes = drill.draft?.notes.join(" ") ?? "";
  assert.match(notes, /not drafted: this product does not change weights or unknown policies/);
  assert.deepEqual(
    drill.draft?.smart?.ops.map((o) => o.ruleId),
    [1],
  );
});

test("a lost key named by its address is lost in every slot the address stands for", () => {
  const key = Keypair.fromRawEd25519Seed(Buffer.from(raw(110)));
  const asKey = ed25519Signer(C.ed25519Verifier, key.rawPublicKey());
  const asAccount = delegatedSigner(key.publicKey());
  const rules = [
    gov(team(2, 3), 2),
    rule(
      2,
      "payout XLM",
      { kind: "call", contract: TOKEN },
      [asKey, asAccount, person(2)],
      [thr(2)],
    ),
  ];
  const drill = drillLoss(input(rules), [key.publicKey()]);
  assert.deepEqual(
    drill.lost.map((l) => l.id).sort(),
    [signerId(asAccount), signerId(asKey)].sort(),
  );
  const byId = drillLoss(input(rules), [signerId(asKey)]);
  assert.equal(byId.lost.find((l) => l.id === signerId(asAccount))?.sameKeyAs, signerId(asKey));
});

test("every key in turn, with the one that freezes governance named", () => {
  const each = drillEachKey(input([gov(team(1, 2, 3), 3), pay()]));
  assert.equal(each.rows.length, 3);
  assert.deepEqual([...each.freezers].sort(), [idOf(1), idOf(2), idOf(3)].sort());
  assert.ok(each.rows.every((r) => !r.recoveryPossible));
  const safe = drillEachKey(input([gov(), pay()]));
  assert.deepEqual(safe.stoppers, []);
  assert.ok(safe.rows.every((r) => r.recoveryPossible));
});
