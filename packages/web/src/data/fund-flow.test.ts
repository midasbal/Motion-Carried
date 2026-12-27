import assert from "node:assert/strict";
import { test } from "node:test";
import { type RuleView, type SignerRef, TESTNET_CONTRACTS } from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import { FUND_KEEP_DAYS, fundSteps, fundTreasury } from "./create.js";
import { fakePool, testApp } from "./test-support.js";
import { bootstrapFundReason, bootstrapPayoutWarning, loadBootstrapHolder } from "./treasury.js";
import type { TreasuryReads } from "./treasury-read.js";

const ACCOUNT = "CC5MW2BD726WNLVCKBEQ6LGMQFCLX26J4O3XP3YIDYJXNHHXANMNSXR3";

const setupKey: SignerRef = {
  kind: "external",
  verifier: TESTNET_CONTRACTS.ed25519Verifier,
  keyData: Keypair.random().rawPublicKey(),
};
const passkey = (n: number): SignerRef => ({
  kind: "external",
  verifier: TESTNET_CONTRACTS.webauthnVerifier,
  keyData: Uint8Array.from([4, ...new Array(64).fill(n)]),
});
const rule = (
  id: number,
  name: string,
  signers: SignerRef[],
  kind: "default" | "call" = "default",
) =>
  ({
    id,
    name,
    scope: kind === "default" ? { kind: "default" } : { kind: "call", contract: ACCOUNT },
    validUntil: null,
    signers,
    policies: [],
  }) as unknown as RuleView;

const readsOf = (rules: RuleView[] | Error): TreasuryReads =>
  ({ rules: async () => (rules instanceof Error ? Promise.reject(rules) : rules) }) as never;

test("while rule 0 is held outside the team the faucet is off with its own reason and the payout link carries a warning; once it is gone neither is said", async () => {
  const app = testApp(fakePool({}));
  const team = [passkey(1), passkey(2), passkey(3)];
  const held = await loadBootstrapHolder(
    app,
    readsOf([rule(0, "setup", [setupKey]), rule(1, "governance", team)]),
  );
  assert.ok(held, "the holder is named");
  assert.doesNotMatch(held ?? "", /external:/);
  assert.match(bootstrapFundReason(held ?? ""), /Off until setup rule 0 is removed/);
  assert.match(bootstrapPayoutWarning(held ?? ""), /do not fund this treasury/);
  assert.equal(await loadBootstrapHolder(app, readsOf([rule(1, "governance", team)])), undefined);
  // Rules that cannot be read give no warning of their own: the attention section says so.
  assert.equal(await loadBootstrapHolder(app, readsOf(new Error("no node"))), undefined);
});

test("funding keeps the new balance entry alive for 90 days in the same flow, paid by the page's key, and says so; a failure still says where the page's own control is", async (t) => {
  const app = testApp(fakePool({}), undefined, {});
  const order: string[] = [];
  const plan = { code: "ab12cd34", nothing: undefined, entries: ["the XLM balance"] };
  t.mock.method(fundSteps, "fund", async (_n: unknown, account: string) => {
    order.push(`fund ${account}`);
  });
  t.mock.method(fundSteps, "plan", async (_a: unknown, account: string, days: number) => {
    order.push(`plan ${account} ${days}`);
    return plan as never;
  });
  t.mock.method(fundSteps, "send", async (_a: unknown, p: { code: string }, typed: string) => {
    order.push(`send ${p.code === typed}`);
    return { daysAfter: 90.2 } as never;
  });
  const said = await fundTreasury(app, ACCOUNT);
  assert.deepEqual(order, [`fund ${ACCOUNT}`, `plan ${ACCOUNT} ${FUND_KEEP_DAYS}`, "send true"]);
  assert.match(said, /faucet funded/);
  assert.match(
    said,
    /extended to 90 days \(the chain now shows 90 days left\), paid by the key this page uses for fees/,
  );

  t.mock.method(fundSteps, "send", async () => {
    throw new Error("the network refused");
  });
  const failed = await fundTreasury(app, ACCOUNT);
  assert.match(failed, /faucet funded/);
  assert.match(
    failed,
    /could not be extended from here \(the network refused\).*Extend or restore rent/,
  );

  // The node does not show the entry yet: the flow looks again, and then points to the page's control.
  t.mock.method(fundSteps, "pause", async () => undefined);
  let looks = 0;
  t.mock.method(fundSteps, "plan", async () => {
    looks += 1;
    return { code: "x", nothing: "Nothing to extend" } as never;
  });
  const waiting = await fundTreasury(app, ACCOUNT);
  assert.ok(looks > 1);
  assert.match(waiting, /not shown by the node yet.*Extend or restore rent/);
});
