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
  renderCreatePlan,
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
  const dear = estimateCreateCost(plan, { deploy: 10_913_884n });
  const rule = (c: typeof calm) => c.lines.find((l) => /governance/.test(l.text))?.stroops ?? 0n;
  assert.ok(rule(dear) > rule(calm) * 6n, "a dearer deployment makes the later calls dearer");
  const rent = (c: typeof calm) => c.lines.find((l) => /extend/.test(l.text))?.stroops ?? 0n;
  const measured = estimateCreateCost(plan, {
    deploy: 1_468_957n,
    extendRate: { perEntryPerDay: 1_000_000n, fixed: 10_000n },
  });
  assert.ok(rent(measured) > rent(calm) * 10n, "the measured rent rate is used");
});

test("when the network's fees are far above their usual level the refusal is one sentence with the cause and the measured numbers", () => {
  const plan = buildCreatePlan({
    ...input(
      [0, 1, 2, 3].map((n) => passkey(n, true)),
      creator,
    ),
    extendDays: 90,
  });
  const cost = estimateCreateCost(plan, { deploy: 400_000_000n });
  const prices = { deploy: 266.7, rent: 99.9, readAt: "2026-12-22T15:00:00Z" };
  const short = fundsProblem(cost, 50n * 10n ** 7n, prices) ?? "";
  assert.ok(short.includes(PRICE_REFUSAL_MARK), short);
  assert.match(short, /deployment costs 266\.7 times and keeping an entry longer 99\.9 times/);
  assert.match(short, /read 2026-12-22T15:00:00Z/);
  assert.match(short, /Nothing was sent/);
  assert.ok(!short.includes("txInsufficientBalance"));
  // The plan screen says it too, and at ordinary prices nothing changes.
  assert.ok(renderCreatePlan(plan, cost, 10n ** 10n, prices).includes(PRICE_REFUSAL_MARK));
  assert.ok(
    !renderCreatePlan(plan, cost, 10n ** 10n, { deploy: 1.2, readAt: "x" }).includes(
      PRICE_REFUSAL_MARK,
    ),
  );
  assert.ok(
    !(fundsProblem(cost, 1n, { deploy: 2, readAt: "x" }) ?? "").includes(PRICE_REFUSAL_MARK),
  );
  assert.equal(pricesElevated({ deploy: 9.9, rent: 1, readAt: "x" }), false);
  assert.equal(pricesElevated({ deploy: 1, rent: 10, readAt: "x" }), true);
});
