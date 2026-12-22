import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import {
  buildCreatePlan,
  type CreateInput,
  estimateCreateCost,
  fundsProblem,
  type PlanSigner,
  PRICE_REFUSAL_MARK,
  planBody,
  pricesElevated,
  priceWarning,
  renderCreatePlan,
  xlmText,
} from "./create-plan.js";
import { CreateStopped, explainStop, prepareCreate, recoveryText } from "./create-run.js";
import { SetupFailed } from "./setup.js";
import { ed25519Signer, externalSigner } from "./signers.js";

const passkey = (n: number, here: boolean): PlanSigner => {
  const keyData = new Uint8Array(65 + 8);
  keyData[0] = 0x04;
  keyData.fill(n + 1, 1);
  return {
    ref: externalSigner(TESTNET_CONTRACTS.webauthnVerifier, keyData),
    label: `passkey ${n}`,
    ...(here ? { here: true as const } : {}),
  };
};

const input = (signers: PlanSigner[], deployer: string): CreateInput => ({
  network: "testnet",
  signers,
  tokens: [
    {
      contract: TESTNET_CONTRACTS.nativeAsset,
      label: "XLM",
      decimals: 7,
      limit: 10_000_000_000n,
    },
  ],
  deployer: { address: deployer, disposable: true },
  memberKeys: [],
});

const creator = Keypair.random().publicKey();

test("passkeys held in the browser meet governance in a full setup, and fewer leave a handover", () => {
  const all = [passkey(0, true), passkey(1, true), passkey(2, true), passkey(3, false)];
  const full = buildCreatePlan(input(all, creator));
  assert.equal(full.mode, "full");
  assert.equal(full.signing.length, 3);
  assert.match(full.modeReason, /3 of the 4/);
  assert.match(full.token, /^[0-9a-f]{8}$/);
  const few = buildCreatePlan(
    input([passkey(0, true), passkey(1, true), passkey(2, false), passkey(3, false)], creator),
  );
  assert.equal(few.mode, "handover");
  assert.ok(few.findings.some((f) => f.code === "handover"));
});

test("a passkey line without the held mark is never signed for here", () => {
  const plan = buildCreatePlan(
    input(
      [0, 1, 2, 3].map((n) => passkey(n, false)),
      creator,
    ),
  );
  assert.equal(plan.mode, "handover");
  assert.equal(plan.signing.length, 0);
});

test("the plan text says the paying key is disposable and what a handover then leaves", () => {
  const plan = buildCreatePlan(
    input([passkey(0, true), passkey(1, false), passkey(2, false), passkey(3, false)], creator),
  );
  const body = planBody(plan);
  assert.match(body, /made in this page for this creation only/);
  assert.match(body, /nobody can use rule 0 any more/);
});

test("a disposable paying key that is also a signer is refused before anything is read", async () => {
  const kp = Keypair.random();
  const signer: PlanSigner = {
    ref: ed25519Signer(TESTNET_CONTRACTS.ed25519Verifier, kp.rawPublicKey()),
    label: kp.publicKey(),
    address: kp.publicKey(),
  };
  const env = {} as Parameters<typeof prepareCreate>[0];
  await assert.rejects(
    () =>
      prepareCreate(
        env,
        input([signer, passkey(1, true), passkey(2, true), passkey(3, true)], kp.publicKey()),
        {
          disposableCreator: true,
        },
      ),
    (e: unknown) => e instanceof CreateStopped && /cannot be a signer/.test(e.message),
  );
});

test("a stop after the account exists says what stands, for a key that is gone with its page", () => {
  const plan = buildCreatePlan(
    input([passkey(0, true), passkey(1, false), passkey(2, false), passkey(3, false)], creator),
  );
  const failed = new SetupFailed(creator, [], false, new Error("late"));
  const text = recoveryText(plan, failed, { registered: true, disposableCreator: true });
  assert.match(text, /gone when the page closes/);
  assert.match(text, /NOT SAFE TO FUND/);
  const same = explainStop(plan, failed, {}, { disposableCreator: true });
  assert.match(same ?? "", /NOT SAFE TO FUND/);
  assert.equal(explainStop(plan, new Error("other"), {}), undefined);
});

test("the cost of the calls after the deployment follows what a deployment costs now, and the rent follows the rate measured", () => {
  const plan = buildCreatePlan({
    ...input(
      [0, 1, 2, 3].map((n) => passkey(n, true)),
      creator,
    ),
    extendDays: 90,
  });
  const calm = estimateCreateCost(plan, { deploy: 1_468_957n });
  const costly = estimateCreateCost(plan, { deploy: 10_913_884n });
  const rule = (c: typeof calm) => c.lines.find((l) => /governance/.test(l.text))?.stroops ?? 0n;
  assert.ok(
    rule(costly) > rule(calm) * 6n,
    "a deployment that costs more makes the later calls cost more",
  );
  const rent = (c: typeof calm) => c.lines.find((l) => /extend/.test(l.text))?.stroops ?? 0n;
  const measured = estimateCreateCost(plan, {
    deploy: 1_468_957n,
    extendRate: { perEntryPerDay: 1_000_000n, fixed: 10_000n },
  });
  assert.ok(rent(measured) > rent(calm) * 10n, "the measured rent rate is used");
});

test("the refusal reads as a plain sentence: amounts to two decimals, how many times the usual cost, the cause, what to do", () => {
  const plan = buildCreatePlan({
    ...input(
      [0, 1, 2, 3].map((n) => passkey(n, true)),
      creator,
    ),
    extendDays: 90,
  });
  const prices = { deploy: 473.2, rent: 99.9, readAt: "2026-12-22T15:00:00Z" };
  const cost = estimateCreateCost(plan, { deploy: 700_000_000n });
  const poor = fundsProblem(cost, 990_000_000n, prices) ?? "";
  assert.equal(
    poor,
    `Creating this treasury costs about ${xlmText(cost.total)} XLM now (about 473 times its usual cost), and your account can spend 99.00 XLM. The test network is holding more data than it is meant to, which makes every write and every day of storage far more expensive. Add funds to the account or wait for the fees to fall, then run this again; nothing was sent.`,
  );
  assert.ok(poor.includes(PRICE_REFUSAL_MARK));
  assert.ok(!/measured|19 December|txInsufficient|stroops|dear/.test(poor));
  assert.ok(!poor.includes(": "), "no chain of colons");
  // at ordinary prices the sentence is plain and carries no cause
  const ordinary = fundsProblem(cost, 990_000_000n, { deploy: 1.4, readAt: "x" }) ?? "";
  assert.match(
    ordinary,
    /^Creating this treasury costs about [\d,.]+ XLM now, and your account can spend 99\.00 XLM\. Add funds to the account and run this again; nothing was sent\.$/,
  );
  // a step that costs more than a plain transaction can carry is only a cost: with enough funds there is no refusal
  const huge = estimateCreateCost(plan, { deploy: 7_000_000_000n });
  assert.equal(fundsProblem(huge, 10n ** 15n, prices), undefined);
  assert.equal(fundsProblem(cost, 10n ** 14n, prices), undefined);
  assert.ok(renderCreatePlan(plan, cost, 10n ** 10n, prices).includes(PRICE_REFUSAL_MARK));
  assert.ok(
    !renderCreatePlan(plan, cost, 10n ** 10n, { deploy: 1.2, readAt: "x" }).includes(
      PRICE_REFUSAL_MARK,
    ),
  );
  assert.equal(pricesElevated({ deploy: 9.9, rent: 1, readAt: "x" }), false);
  assert.equal(pricesElevated({ deploy: 1, rent: 10, readAt: "x" }), true);
});

test("the warning before a creation starts is silent at ordinary fees and one sentence plus advice when they are far above usual", () => {
  assert.equal(priceWarning({ deploy: 3, readAt: "x" }), undefined);
  const high = priceWarning({ deploy: 473.2, readAt: "x" }) ?? "";
  assert.match(
    high,
    /^Fees on the test network are about 473 times their usual level\. The test network is holding more data than it is meant to, which makes every write and every day of storage far more expensive\./,
  );
  assert.match(high, /wait for the fees to fall if you can/);
  assert.ok(!/No treasury can be created|dear/.test(high));
});
