import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { INCLUSION_FEE_FLOOR_STROOPS } from "../chain.js";
import { RENT_FEE_MARGIN_PERCENT } from "../rent/price.js";
import { TESTNET_READ_SOURCE } from "../testnet.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import {
  amountToStart,
  buildCreatePlan,
  type CreateInput,
  EXTENSION_BID_PERCENT,
  estimateCreateCost,
  fundsProblem,
  type PlanSigner,
  PRICE_REFUSAL_MARK,
  planBody,
  pricesElevated,
  priceWarning,
  renderCreatePlan,
  STEP_BID_PERCENT,
  setupApprovals,
  setupApprovalsSentence,
  xlmText,
} from "./create-plan.js";
import { CreateStopped, explainStop, prepareCreate, recoveryText } from "./create-run.js";
import { RESOURCE_FEE_MARGIN_PERCENT } from "./execute.js";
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

const X = 10_000_000n;
const xlm = (n: number): bigint => BigInt(Math.round(n * 100)) * (X / 100n);

test("the amount needed to start follows the steps: the bids measured with fifteen signers per rule need more than their total charge", () => {
  // Measured on 22 December 2026 at a deploy factor of 556.7: what each step offered and what it was charged.
  const measured = [
    { text: "deploy the account", bid: 264.37, charge: 229.87 },
    { text: 'add rule "governance"', bid: 1031.0, charge: 747.09 },
    { text: 'add rule "payout XLM"', bid: 56.51, charge: 40.93 },
    { text: "prove the governance rule", bid: 89.39, charge: 64.76 },
    { text: "remove rule 0", bid: 0.26, charge: 0.17 },
  ].map((m) => ({ text: m.text, bid: xlm(m.bid), charge: xlm(m.charge) }));
  const total = measured.reduce((a, m) => a + m.charge, 0n);
  assert.equal(total, xlm(1082.82));
  // The worst moment is the first rule: the deployment's charge is spent, and the rule offers 1,031.00.
  assert.equal(amountToStart(measured), xlm(229.87 + 1031.0));
  assert.ok(
    amountToStart(measured) > total,
    "1,260.87 is needed to start against 1,082.82 charged in all",
  );
  // An account holding the total stops after the deployment; the amount needed gets through every step.
  let held = xlm(1100);
  let reached = 0;
  for (const m of measured) {
    if (held < m.bid) break;
    held -= m.charge;
    reached++;
  }
  assert.equal(reached, 1, "1,100 XLM holds the total but is refused at the first rule");
  assert.equal(amountToStart([]), 0n);
  // Steps whose bid is below their charge (never) or a single step: the amount is the first bid.
  assert.equal(amountToStart([{ text: "one", charge: 5n, bid: 7n }]), 7n);
});

test("the plan states the amount needed to start from the steps it estimates, the rent extension included", () => {
  const plan = buildCreatePlan({
    ...input(
      [0, 1, 2, 3].map((n) => passkey(n, true)),
      creator,
    ),
    extendDays: 90,
  });
  const cost = estimateCreateCost(plan, { deploy: 700_000_000n });
  assert.equal(
    cost.steps.reduce((a, st) => a + st.charge, 0n),
    cost.total,
    "the steps add up to the total",
  );
  assert.deepEqual(
    cost.steps.map((st) => st.text.split(" ")[0]),
    ["deploy", "add", "add", "prove", "remove", "extend"],
  );
  assert.ok(cost.needed > cost.total);
  const last = cost.steps[cost.steps.length - 1];
  assert.equal(
    last?.bid,
    ((last?.charge ?? 0n) * (100n + BigInt(RENT_FEE_MARGIN_PERCENT)) + 99n) / 100n +
      INCLUSION_FEE_FLOOR_STROOPS,
    "the extension offers its fee with the rent margin and one inclusion bid, as the sender declares it",
  );
  assert.equal(EXTENSION_BID_PERCENT, 100n + BigInt(RENT_FEE_MARGIN_PERCENT));
  // The calls that cannot be simulated first bid what the sender bids: the fee with its own margin
  // (rounded up as `executeSmart` rounds it) plus one inclusion bid, read now or the floor.
  assert.equal(STEP_BID_PERCENT, 100n + BigInt(RESOURCE_FEE_MARGIN_PERCENT));
  const prove = cost.steps.find((st) => st.text === "prove the governance rule");
  const senderBid = (fee: bigint, inclusion: bigint): bigint =>
    (fee * (100n + BigInt(RESOURCE_FEE_MARGIN_PERCENT)) + 99n) / 100n + inclusion;
  assert.equal(prove?.bid, senderBid(prove?.charge ?? 0n, INCLUSION_FEE_FLOOR_STROOPS));
  const busy = estimateCreateCost(plan, { deploy: 700_000_000n, inclusionBid: 2_500_000n });
  const proveBusy = busy.steps.find((st) => st.text === "prove the governance rule");
  assert.equal(proveBusy?.bid, senderBid(proveBusy?.charge ?? 0n, 2_500_000n));
  // The deployment is sent as simulated, so it offers its charge and no more.
  assert.equal(cost.steps[0]?.bid, cost.steps[0]?.charge);
  // The first rule carries the shared policy contracts' rent, so it is the dearest step to start.
  const rule = cost.steps[1];
  assert.ok((rule?.charge ?? 0n) > (cost.steps[2]?.charge ?? 0n));
  const shown = renderCreatePlan(plan, cost, 10n ** 12n);
  assert.ok(shown.includes("needed in the account to start"));
});

test("the refusal reads as a plain sentence and follows the amount needed to start", () => {
  const plan = buildCreatePlan({
    ...input(
      [0, 1, 2, 3].map((n) => passkey(n, true)),
      creator,
    ),
    extendDays: 90,
  });
  const prices = { deploy: 473.2, rent: 99.9, readAt: "2026-12-22T15:00:00Z" };
  const cost = estimateCreateCost(plan, { deploy: 700_000_000n });
  // An account holding the estimated total, but less than is needed to start, is refused.
  const between = cost.total + (cost.needed - cost.total) / 2n;
  assert.ok(between >= cost.total && between < cost.needed);
  const refused = fundsProblem(cost, between, prices) ?? "";
  assert.equal(
    refused,
    `Creating this treasury costs about ${xlmText(cost.total)} XLM now (about 473 times its usual cost), and the paying account needs ${xlmText(cost.needed)} XLM to start it because a step must offer more than it is finally charged, but it can spend ${xlmText(between)} XLM. The test network is holding more data than it is meant to, which makes every write and every day of storage far more expensive. Add funds to the account or wait for the fees to fall, then run this again; nothing was sent.`,
  );
  assert.ok(refused.includes(PRICE_REFUSAL_MARK));
  assert.ok(!/measured|19 December|txInsufficient|stroops|dear/.test(refused));
  assert.ok(!refused.includes(": "), "no chain of colons");
  // At ordinary prices the sentence carries no cause and no multiple.
  const ordinary = fundsProblem(cost, between, { deploy: 1.4, readAt: "x" }) ?? "";
  assert.match(
    ordinary,
    /^Creating this treasury costs about [\d,.]+ XLM now, and the paying account needs [\d,.]+ XLM to start it because a step must offer more than it is finally charged, but it can spend [\d,.]+ XLM\. Add funds to the account and run this again; nothing was sent\.$/,
  );
  // With what is needed there is no refusal, however large a step is: a step over a plain fee is only a cost.
  assert.equal(fundsProblem(cost, cost.needed, prices), undefined);
  const huge = estimateCreateCost(plan, { deploy: 7_000_000_000n });
  assert.equal(fundsProblem(huge, huge.needed, prices), undefined);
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

test("a full setup says how many passkey prompts follow and why, and a handover says none", () => {
  const four = [0, 1, 2, 3].map((n) => passkey(n, true));
  const full = buildCreatePlan(input(four, creator));
  const a = setupApprovals(full);
  assert.equal(a.perStep, full.signing.length);
  assert.equal(a.steps, full.rules.length + 2);
  assert.equal(a.total, a.perStep * a.steps);
  const text = setupApprovalsSentence(full);
  assert.ok(text.includes(`${a.total} passkey prompts`));
  assert.match(text, /each of the \d+ governance passkeys approves each of the \d+ setup steps/);
  const handover = buildCreatePlan(
    input([passkey(0, true), passkey(1, false), passkey(2, false), passkey(3, false)], creator),
  );
  assert.equal(setupApprovals(handover).total, 0);
  assert.match(setupApprovalsSentence(handover), /No passkey prompt is needed/);
});

test("a plan for a key that is funded later is priced from a public account and never touches the paying key's account", async () => {
  const seen: string[] = [];
  const stop = new Error("stop after the first simulation source");
  const env = {
    network: { name: "testnet", friendbotUrl: "https://friendbot.test" },
    rpc: {
      getAccount: async (address: string) => {
        seen.push(address);
        throw stop;
      },
    },
    horizon: {
      loadAccount: async (address: string) => {
        seen.push(`horizon ${address}`);
        throw new Error("the paying key must not be looked up");
      },
    },
  } as unknown as Parameters<typeof prepareCreate>[0];
  const four = [0, 1, 2, 3].map((n) => passkey(n, true));
  await assert.rejects(
    prepareCreate(env, input(four, creator), { disposableCreator: true, fundedLater: true }),
    (e: unknown) => e === stop,
  );
  assert.deepEqual(seen, [TESTNET_READ_SOURCE]);
  const noFaucet = { ...env, network: { name: "mainnet" } } as unknown as typeof env;
  await assert.rejects(
    prepareCreate(noFaucet, input(four, creator), { fundedLater: true }),
    (e: unknown) => e instanceof CreateStopped && /no faucet/.test(e.message),
  );
});
