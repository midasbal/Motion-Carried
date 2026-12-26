import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { Account, Keypair, type rpc, StrKey, type Transaction } from "@stellar/stellar-sdk";
import { TESTNET } from "../network.js";
import { TESTNET_CONTRACTS as C } from "../testnet-contracts.js";
import { contractIdFromSalt, DeploymentUnknown } from "./deploy.js";
import { PINNED_TESTNET_CONTRACTS } from "./registry.js";
import type { RuleView } from "./rules.js";
import { EarlierAccountFound, SetupFailed, setupSafeTreasury } from "./setup.js";
import { ed25519Signer } from "./signers.js";
import { specView, TESTNET_POLICIES, templateRules } from "./template.js";

const pinned = Object.fromEntries(PINNED_TESTNET_CONTRACTS.map((c) => [c.address, c.wasmHash]));
const alice = ed25519Signer(C.ed25519Verifier, Buffer.alloc(32, 5));
const bob = ed25519Signer(C.ed25519Verifier, Buffer.alloc(32, 6));
const template = {
  signers: [alice, bob],
  governanceThreshold: 2,
  tokens: [{ contract: C.nativeAsset, label: "XLM", limit: 10n }],
};
const salt = Buffer.alloc(32, 9);

/** Rule 0 as a fresh deployment of this template leaves it: the signers, a threshold of 2. */
const freshRule = (over: Partial<RuleView> = {}): RuleView => ({
  id: 0,
  name: "Default",
  scope: { kind: "default" },
  validUntil: null,
  signers: [alice, bob],
  policies: [{ address: C.thresholdPolicy, kind: "threshold", threshold: 2, policyId: 0 }],
  ...over,
});

/** A node that takes a deployment but never shows its result, and counts what it was sent. */
function slowNode(deployer: Keypair) {
  const sent: Transaction[] = [];
  const server = {
    getLatestLedger: async () => ({ sequence: 100 }),
    getAccount: async () => new Account(deployer.publicKey(), "3"),
    getFeeStats: async () => ({ sorobanInclusionFee: { p90: "100" } }),
    prepareTransaction: async (tx: Transaction) => tx,
    sendTransaction: async (tx: Transaction) => {
      sent.push(tx);
      return { status: "PENDING", hash: Buffer.from(tx.hash()).toString("hex") };
    },
    getTransaction: async () => ({ status: "NOT_FOUND" }),
  } as unknown as rpc.Server;
  return { server, sent };
}

const params = (deployer: Keypair, over: Record<string, unknown> = {}) => ({
  template,
  deployer,
  salt,
  readWasmHashes: async () => pinned,
  approve: async () => {
    throw new Error("the first rule step was reached");
  },
  ...over,
});

test("a deployment whose result never showed up is continued on, not made twice, when the setup is run again", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const deployer = Keypair.random();
  const address = contractIdFromSalt(TESTNET.passphrase, deployer.publicKey(), salt);
  try {
    const first = slowNode(deployer);
    const running = setupSafeTreasury(
      first.server,
      TESTNET,
      params(deployer, { readAccount: async () => undefined }),
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    for (let i = 0; i < 200; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      mock.timers.tick(1500);
    }
    const lost = await running;
    assert.ok(lost instanceof DeploymentUnknown);
    assert.equal(lost.contract, address, "the address is known before the deployment lands");
    assert.equal(first.sent.length, 1);
  } finally {
    mock.timers.reset();
  }

  // The deployment landed after all. Run again with the same salt: nothing is sent to deploy.
  const second = slowNode(deployer);
  const steps: string[] = [];
  const again = await setupSafeTreasury(
    second.server,
    TESTNET,
    params(deployer, {
      readAccount: async (a: string) =>
        a === address ? { wasmHash: C.accountWasmHash, rules: [freshRule()] } : undefined,
      onStep: (s: { id: string }) => steps.push(s.id),
    }),
  ).catch((e: unknown) => e);
  assert.ok(
    again instanceof SetupFailed,
    "it went on to the rule steps, which this node cannot do",
  );
  assert.equal(again.account, address);
  assert.equal(second.sent.length, 0, "no second deployment was sent");
  assert.deepEqual(steps, ["resume"]);
});

test("when the first deployment never landed, the repeated setup deploys it again at the same address", async () => {
  const deployer = Keypair.random();
  const node = slowNode(deployer);
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const running = setupSafeTreasury(
      node.server,
      TESTNET,
      params(deployer, { readAccount: async () => undefined }),
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    for (let i = 0; i < 200; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      mock.timers.tick(1500);
    }
    const e = await running;
    assert.ok(e instanceof DeploymentUnknown);
    assert.equal(node.sent.length, 1, "nothing was there, so it deployed");
    assert.equal(e.contract, contractIdFromSalt(TESTNET.passphrase, deployer.publicKey(), salt));
  } finally {
    mock.timers.reset();
  }
});

test("an account that is past its first step, or is not the one expected, is left alone and named", async () => {
  const deployer = Keypair.random();
  const address = contractIdFromSalt(TESTNET.passphrase, deployer.publicKey(), salt);
  const refuse = async (found: { wasmHash: string; rules: RuleView[] }, why: RegExp) => {
    const node = slowNode(deployer);
    await assert.rejects(
      setupSafeTreasury(node.server, TESTNET, params(deployer, { readAccount: async () => found })),
      (e: unknown) =>
        e instanceof EarlierAccountFound && e.account === address && why.test(e.message),
    );
    assert.equal(node.sent.length, 0);
  };
  const extra: RuleView = { ...freshRule(), id: 1, scope: { kind: "call", contract: address } };
  await refuse(
    { wasmHash: C.accountWasmHash, rules: [freshRule(), extra] },
    /more than the setup rule 0/,
  );
  await refuse(
    { wasmHash: "ab".repeat(32), rules: [freshRule()] },
    /does not run the account code/,
  );
  await refuse(
    { wasmHash: C.accountWasmHash, rules: [freshRule({ signers: [alice] })] },
    /different signer set/,
  );
  assert.ok(StrKey.isValidContract(address));
});

test("a node that does not hold the new account yet is asked again before the setup stops", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  const deployer = Keypair.random();
  const address = contractIdFromSalt(TESTNET.passphrase, deployer.publicKey(), salt);
  let reads = 0;
  const server = {
    ...slowNode(deployer).server,
    getLedgerEntries: async () => {
      reads++;
      return { entries: [], latestLedger: 100 };
    },
  } as unknown as rpc.Server;
  try {
    const running = setupSafeTreasury(
      server,
      TESTNET,
      params(deployer, {
        readAccount: async (a: string) =>
          a === address ? { wasmHash: C.accountWasmHash, rules: [freshRule()] } : undefined,
      }),
    ).catch((e: unknown) => e);
    for (let i = 0; i < 40; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      mock.timers.tick(2000);
    }
    const stopped = await running;
    assert.ok(stopped instanceof SetupFailed);
    assert.match(stopped.message, /was not found on the network/);
    assert.equal(reads, 6);
  } finally {
    mock.timers.reset();
  }
});

test("a run told to continue on an account keeps the rules already there and sends no deployment", async () => {
  const deployer = Keypair.random();
  const account = contractIdFromSalt(TESTNET.passphrase, Keypair.random().publicKey(), salt);
  const [governance] = templateRules(template, account);
  const added: RuleView = {
    id: 1,
    name: governance?.name ?? "",
    scope: governance?.scope as RuleView["scope"],
    validUntil: null,
    signers: [alice, bob],
    policies: [{ address: C.thresholdPolicy, kind: "threshold", threshold: 2, policyId: 0 }],
  };
  const node = slowNode(deployer);
  const steps: { id: string; step: string }[] = [];
  const again = await setupSafeTreasury(
    node.server,
    TESTNET,
    params(deployer, {
      continueOn: account,
      readAccount: async (a: string) =>
        a === account ? { wasmHash: C.accountWasmHash, rules: [freshRule(), added] } : undefined,
      onStep: (s: { id: string; step: string }) => steps.push(s),
    }),
  ).catch((e: unknown) => e);
  assert.ok(
    again instanceof SetupFailed,
    "it went on to the next rule step, which this node cannot do",
  );
  assert.equal(again.account, account);
  assert.equal(node.sent.length, 0, "nothing was deployed");
  assert.equal(steps[0]?.id, "resume");
  assert.match(steps[0]?.step ?? "", /1 rule already on chain/);
});

test("a continued run counts every rule of its plan already on chain as done, and goes on to the first one that is missing, sending nothing before it", async () => {
  const deployer = Keypair.random();
  const account = contractIdFromSalt(TESTNET.passphrase, Keypair.random().publicKey(), salt);
  const intended = templateRules(template, account);
  assert.ok(intended.length >= 2, "the plan holds more than its governance rule");
  const onChain = (count: number): RuleView[] => [
    freshRule(),
    ...intended.slice(0, count).map((spec, i) => specView(spec, i + 1, TESTNET_POLICIES)),
  ];
  for (let have = 0; have < intended.length; have++) {
    const node = slowNode(deployer);
    const steps: { id: string; step: string }[] = [];
    const run = await setupSafeTreasury(
      node.server,
      TESTNET,
      params(deployer, {
        continueOn: account,
        readAccount: async () => ({ wasmHash: C.accountWasmHash, rules: onChain(have) }),
        onStep: (s: { id: string; step: string }) => steps.push(s),
      }),
    ).catch((e: unknown) => e);
    assert.ok(run instanceof SetupFailed, `${have} rules on chain: it went on to a rule step`);
    assert.equal(node.sent.length, 0, "nothing was sent");
    assert.deepEqual(
      steps.map((s) => s.id),
      ["resume"],
      "no rule was added before the failing step",
    );
    assert.match(
      steps[0]?.step ?? "",
      new RegExp(`${have} rules? already on chain`),
      `${have} rules are counted as done`,
    );
  }
});

test("a continued run on an account that holds every rule of its plan sends nothing, adds nothing and completes", async () => {
  const deployer = Keypair.random();
  const account = contractIdFromSalt(TESTNET.passphrase, Keypair.random().publicKey(), salt);
  const intended = templateRules(template, account);
  const rules = [
    freshRule(),
    ...intended.map((spec, i) => specView(spec, i + 1, TESTNET_POLICIES)),
  ];
  const node = slowNode(deployer);
  const steps: string[] = [];
  const done = await setupSafeTreasury(
    node.server,
    TESTNET,
    params(deployer, {
      continueOn: account,
      stopAfterRules: true,
      readAccount: async () => ({ wasmHash: C.accountWasmHash, rules }),
      approve: async () => {
        throw new Error("nothing is left to approve");
      },
      onStep: (s: { id: string }) => steps.push(s.id),
    }),
  );
  assert.equal(node.sent.length, 0, "no transaction was sent");
  assert.deepEqual(steps, ["resume", "read-back", "handover"]);
  assert.equal(done.account, account);
  assert.equal(done.rules.length, rules.length);
  assert.equal(done.governanceRuleId, 1);
});

test("a run told to continue refuses an account that is not an unfinished run of its plan", async () => {
  const deployer = Keypair.random();
  const account = contractIdFromSalt(TESTNET.passphrase, Keypair.random().publicKey(), salt);
  const refuse = async (
    found: { wasmHash: string; rules: RuleView[] } | undefined,
    why: RegExp,
  ) => {
    const node = slowNode(deployer);
    await assert.rejects(
      setupSafeTreasury(
        node.server,
        TESTNET,
        params(deployer, { continueOn: account, readAccount: async () => found }),
      ),
      (e: unknown) => e instanceof EarlierAccountFound && why.test(e.message),
    );
    assert.equal(node.sent.length, 0);
  };
  const stranger: RuleView = {
    ...freshRule(),
    id: 1,
    name: "somebody else's",
    scope: { kind: "call", contract: account },
  };
  await refuse(undefined, /no such account/);
  await refuse({ wasmHash: C.accountWasmHash, rules: [freshRule(), stranger] }, /does not intend/);
  await refuse(
    { wasmHash: C.accountWasmHash, rules: [{ ...stranger, id: 1 }] },
    /no setup rule 0 any more/,
  );
  await refuse(
    { wasmHash: "ab".repeat(32), rules: [freshRule()] },
    /does not run the account code/,
  );
});
