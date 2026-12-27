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
import type { SmartState } from "../proposals/revalidate.js";
import { TESTNET_CONTRACTS as C } from "../testnet-contracts.js";
import { drillEachKey, drillLoss } from "./drill.js";
import { type AuthorityInput, buildAuthorityMap } from "./map.js";
import { renderAuthorityMap, renderDrill, renderEachKey } from "./render.js";

const raw = (n: number): Uint8Array => new Uint8Array(32).fill(n);
const ACCOUNT = StrKey.encodeContract(raw(1));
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
const limit: PolicyView = {
  address: C.spendingLimitPolicy,
  kind: "spending-limit",
  limit: 2_000_000_000n,
  periodLedgers: 17_280,
  policyId: 1,
};
const rule = (
  id: number,
  name: string,
  scope: RuleView["scope"],
  who: SignerRef[],
  policies: PolicyView[],
  validUntil: number | null = null,
): RuleView => ({
  id,
  name,
  scope,
  validUntil,
  signers: who,
  signerIds: who.map((_, i) => i),
  policies,
});
const team = [1, 2, 3].map(person);
const state = (rules: RuleView[]): SmartState => ({
  ledger: LEDGER,
  wasmHash: C.accountWasmHash,
  rules,
  units: { [C.nativeAsset]: { symbol: "XLM", decimals: 7 } },
});
const input = (rules: RuleView[]): AuthorityInput => ({
  kind: "smart",
  account: ACCOUNT,
  state: state(rules),
});
const safe = [
  rule(1, "governance", { kind: "call", contract: ACCOUNT }, team, [thr(2)]),
  rule(2, "payout XLM", { kind: "call", contract: C.nativeAsset }, team, [thr(2), limit]),
];

test("a smart treasury's map names every rule with what it covers, needs, who signs and its limit", () => {
  const text = renderAuthorityMap(buildAuthorityMap(input(safe)), "testnet");
  assert.match(text, /rules read at ledger 5000000/);
  assert.match(text, /"governance" \(rule 1\)\n\s+covers: +calls to the treasury itself/);
  assert.match(text, /valid until: +never ends/);
  assert.match(text, /needs: +2 of 3 approvals/);
  assert.match(text, /signers: +key 1, key 2, key 3/);
  assert.match(text, /limit: +200 XLM per about 24\.0 hours/);
  assert.match(text, /Limit: up to 200 XLM per about 24\.0 hours/);
  assert.match(text, /Smallest groups: key \d \+ key \d; key \d \+ key \d; key \d \+ key \d/);
  assert.match(text, /Can do something alone: no key/);
  assert.match(text, /not inspected/, "the honest limits are printed");
});

test("a limit says what the period has spent and what is left, or says it could not be read", () => {
  const read = (headroom?: SmartState["headroom"]): string =>
    renderAuthorityMap(
      buildAuthorityMap({
        kind: "smart",
        account: ACCOUNT,
        state: { ...state(safe), ...(headroom ? { headroom } : {}) },
      }),
      "testnet",
    );
  const room = (spent: bigint, remaining = 2_000_000_000n - spent) => ({
    2: {
      limit: 2_000_000_000n,
      periodLedgers: 17_280,
      spent,
      remaining,
      ledger: LEDGER,
      releases: [],
      source: "policy-history" as const,
    },
  });
  const some = read(room(32_345_678n));
  assert.match(
    some,
    /limit: +200 XLM per about 24\.0 hours: 3\.2345678 spent this period, 196\.7654322 left/,
  );
  assert.match(
    some,
    /Limit: up to 200 XLM per about 24\.0 hours: 3\.2345678 spent this period, 196\.7654322 left/,
  );
  assert.match(read(room(0n)), /: 0 spent this period, 200 left/);
  assert.match(
    read(room(2_100_000_000n, -100_000_000n)),
    /210 spent this period, 0 left/,
    "a limit lowered below what was spent leaves nothing, never a negative figure",
  );
  const unread = read();
  assert.match(
    unread,
    /limit: +200 XLM per about 24\.0 hours \(what this period has spent could not be read just now\)/,
  );
  assert.doesNotMatch(unread, /spent this period/);
  assert.doesNotMatch(unread, /not part of the map/);
});

test("an ended rule is marked expired and an unknown policy is shown as unknown, never as a number", () => {
  const strange: PolicyView = { address: StrKey.encodeContract(raw(9)), kind: "unknown" };
  const text = renderAuthorityMap(
    buildAuthorityMap(
      input([
        rule(1, "governance", { kind: "call", contract: ACCOUNT }, team, [thr(2)], LEDGER - 10),
        rule(2, "payout XLM", { kind: "call", contract: C.nativeAsset }, team, [strange]),
      ]),
    ),
    "testnet",
  );
  assert.match(text, /valid until: +EXPIRED: it ended at ledger 4999990/);
  assert.match(text, /UNKNOWN: +a policy this product does not know/);
  assert.match(text, /needs: +unknown/);
  assert.match(text, /Possible: cannot be told. Only a rule this product cannot read/);
});

test("a passkey is listed with the id a person names it by, and one key in two slots is called one person", () => {
  const key = Keypair.random();
  const passkey = externalSigner(
    C.webauthnVerifier,
    new Uint8Array([4, ...raw(7), ...raw(8), ...raw(9)]),
  );
  const asKey = ed25519Signer(C.ed25519Verifier, key.rawPublicKey());
  const text = renderAuthorityMap(
    buildAuthorityMap(
      input([
        rule(
          1,
          "governance",
          { kind: "call", contract: ACCOUNT },
          [passkey, asKey, delegatedSigner(key.publicKey())],
          [thr(2)],
        ),
      ]),
    ),
    "testnet",
  );
  // The passkey is named by "passkey" and its check; the raw id is not printed (it stays in the JSON map).
  assert.match(text, /passkey [0-9a-f]{8}\b/);
  assert.ok(!text.includes(signerId(passkey)));
  assert.doesNotMatch(text, /\bid external:/);
  const map = buildAuthorityMap(
    input([rule(1, "governance", { kind: "call", contract: ACCOUNT }, [passkey], [thr(1)])]),
  );
  assert.ok(map.signers.some((s) => s.id === signerId(passkey)));
  assert.match(text, /one person: .*are the same key/);
});

test("text from the chain cannot carry a control character to the terminal", () => {
  const text = renderAuthorityMap(
    buildAuthorityMap(
      input([rule(1, "gov\u001b[2Jernance", { kind: "call", contract: ACCOUNT }, team, [thr(2)])]),
    ),
    "testnet",
  );
  assert.ok(!text.includes("\u001b"));
  assert.match(text, /gov\\u\{1b\}\[2Jernance/);
});

test("a drill prints the lost keys, the draft as the planner words it, the commands and that nothing was posted", () => {
  const d = drillLoss(input(safe), [signerId(team[0] as SignerRef)]);
  const text = renderDrill(d, { commands: ["carried govern remove-signer C --key NAME"] });
  assert.match(text, /^Lost: /);
  assert.match(text, /GOVERNANCE|REMAINS +Change rules/);
  assert.match(text, /The change the govern planner would build \(a dry run\):\n {2}1\. Remove /);
  assert.match(text, /CRITICAL {2}After this change governance/);
  assert.match(
    text,
    /replace NAME with one of their keys\):\n {2}carried govern remove-signer C --key NAME/,
  );
  assert.match(text, /asks for its id to be typed/);
  assert.match(text, /This drill posted nothing and signed nothing\./);
});

test("a drill that cannot recover says what is gone and prints no command", () => {
  const d = drillLoss(input(safe), [
    signerId(team[0] as SignerRef),
    signerId(team[1] as SignerRef),
  ]);
  const text = renderDrill(d);
  assert.match(text, /The treasury cannot be changed again\./);
  assert.match(text, /GONE +Change rules/);
  assert.doesNotMatch(text, /To carry it out/);
});

test("each key in turn gets one line, and the lists name the keys that stop or freeze", () => {
  const rules = [
    rule(1, "governance", { kind: "call", contract: ACCOUNT }, team, [thr(3)]),
    rule(2, "payout XLM", { kind: "call", contract: C.nativeAsset }, team, [thr(2), limit]),
  ];
  const map = buildAuthorityMap(input(rules));
  const text = renderEachKey(map, drillEachKey(input(rules)));
  assert.equal((text.match(/stops Change rules/g) ?? []).length, 3);
  assert.match(
    text,
    /Keys whose loss alone freezes the rules and signers for good: key 1, key 2, key 3/,
  );
});

test("for an account the reader does not run, the map says account and its signers, never treasury or your team", () => {
  const map = buildAuthorityMap(input(safe));
  const mine = renderAuthorityMap(map, "testnet");
  assert.match(mine, /treasury /);
  assert.match(mine, /What your team can do:/);
  const theirs = renderAuthorityMap(map, "testnet", { subject: "account" });
  assert.match(theirs, /Authority map of the smart account C/);
  assert.match(theirs, /What this account's signers can do:/);
  assert.doesNotMatch(theirs, /treasury|your team/i);
});
