import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, Keypair, nativeToScVal, type rpc, StrKey, xdr } from "@stellar/stellar-sdk";
import { proposalFromFixture } from "../fixtures.js";
import { TESTNET } from "../network.js";
import { TESTNET_CONTRACTS as C } from "../testnet-contracts.js";
import {
  confirmDeployedAddress,
  contractIdFromSalt,
  deploySmartAccount,
  reliedOn,
  thresholdParams,
} from "./deploy.js";
import { prepareExecution } from "./execute.js";
import {
  contractsToCheck,
  detectBatchContracts,
  PinnedContractRefused,
  pinProblems,
  readWasmHashes,
} from "./pins.js";
import { BATCH_WASM_HASHES, PINNED_TESTNET_CONTRACTS } from "./registry.js";
import { type RuleView, readAccountRules, requirementText } from "./rules.js";
import { setupSafeTreasury } from "./setup.js";
import { ed25519Signer, signerScVal } from "./signers.js";

const pinned = Object.fromEntries(PINNED_TESTNET_CONTRACTS.map((c) => [c.address, c.wasmHash]));
const BATCH = StrKey.encodeContract(Buffer.alloc(32, 3));
const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 1));

/** A node whose contract instances run the code given per address (and counts how often it is asked). */
function node(code: Record<string, string>) {
  let asked = 0;
  const server = {
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
      asked++;
      return {
        entries: keys.flatMap((k) => {
          if (k.type !== "contractData") return [];
          const contract = Address.fromScAddress(k.contractData.contract).toString();
          const hash = code[contract];
          if (hash === undefined) return [];
          return [
            {
              key: k,
              val: xdr.LedgerEntryData.contractData(
                new xdr.ContractDataEntry({
                  ext: xdr.ExtensionPoint.fromXDR(Buffer.alloc(4)),
                  contract: k.contractData.contract,
                  key: xdr.ScVal.scvLedgerKeyContractInstance(),
                  durability: xdr.ContractDataDurability.persistent,
                  val: xdr.ScVal.scvContractInstance(
                    new xdr.ScContractInstance({
                      executable: xdr.ContractExecutable.contractExecutableWasm(
                        Buffer.from(hash, "hex") as never,
                      ),
                      storage: null,
                    }),
                  ),
                }),
              ),
            },
          ];
        }),
      };
    },
  } as unknown as rpc.Server;
  return { server, asked: () => asked };
}

test("the chain's code is read once per node and remembered", async () => {
  const n = node({ ...pinned });
  const first = await readWasmHashes(n.server, [C.thresholdPolicy, C.ed25519Verifier]);
  assert.equal(first[C.thresholdPolicy], pinned[C.thresholdPolicy]);
  await readWasmHashes(n.server, [C.thresholdPolicy]);
  assert.equal(n.asked(), 1, "the second read came from memory");
  const missing = await readWasmHashes(n.server, [BATCH]);
  assert.equal(missing[BATCH], undefined, "an address with no code is left out, not guessed");
});

test("a pinned contract passes only with its pinned code, and unreadable or unreviewed ones are problems", () => {
  const problems = (hashes: Record<string, string>) =>
    pinProblems(
      [
        { address: C.thresholdPolicy, role: "policy" },
        { address: C.webauthnVerifier, role: "verifier" },
        { address: BATCH, role: "batch" },
      ],
      hashes,
    );
  assert.deepEqual(problems({ ...pinned, [BATCH]: BATCH_WASM_HASHES[0] as string }), []);
  const changed = problems({
    ...pinned,
    [C.thresholdPolicy]: "ab".repeat(32),
    [BATCH]: "cd".repeat(32),
  });
  assert.deepEqual(
    changed.map((p) => `${p.role}:${p.kind}`),
    ["policy:changed", "batch:changed"],
  );
  assert.equal(problems({}).length, 3);
  // A verifier is not a policy: the wrong role is not reviewed.
  assert.equal(
    pinProblems([{ address: C.ed25519Verifier, role: "policy" }], pinned)[0]?.kind,
    "not-reviewed",
  );
  assert.equal(
    pinProblems([{ address: C.nativeAsset, role: "policy" }], {
      [C.nativeAsset]: "00".repeat(32),
    })[0]?.kind,
    "not-reviewed",
  );
});

test("a treasury is never deployed on a policy or verifier that is not the pinned code", async () => {
  const payer = Keypair.random();
  const signers = [ed25519Signer(C.ed25519Verifier, Buffer.alloc(32, 5))];
  const policies = [{ policy: C.thresholdPolicy, params: thresholdParams(1) }];
  let sent = 0;
  const server = {
    getAccount: async () => {
      sent++;
      throw new Error("must not be reached");
    },
  } as unknown as rpc.Server;
  const deploy = (hashes: Record<string, string>) =>
    deploySmartAccount(server, TESTNET, payer, {
      wasmHash: C.accountWasmHash,
      signers,
      policies,
      readWasmHashes: async () => hashes,
    });
  await assert.rejects(
    deploy({ ...pinned, [C.thresholdPolicy]: "ee".repeat(32) }),
    (e: unknown) => e instanceof PinnedContractRefused && /policy .* now runs code/.test(e.message),
  );
  await assert.rejects(deploy({}), PinnedContractRefused);
  assert.equal(sent, 0, "nothing was read from the payer's account, so nothing was sent");
  // The contracts a new account would trust are exactly its policies and its signers' verifiers.
  assert.deepEqual(reliedOn(signers, policies), [
    { address: C.thresholdPolicy, role: "policy" },
    { address: C.ed25519Verifier, role: "verifier" },
  ]);
});

test("setup refuses before deploying when the batch contract is not the pinned build", async () => {
  const server = { getLatestLedger: async () => ({ sequence: 1 }) } as unknown as rpc.Server;
  await assert.rejects(
    setupSafeTreasury(server, TESTNET, {
      template: {
        signers: [ed25519Signer(C.ed25519Verifier, Buffer.alloc(32, 5))],
        tokens: [{ contract: C.nativeAsset, label: "XLM", limit: 10n }],
        batchContract: BATCH,
      },
      deployer: Keypair.random(),
      approve: async () => [],
      readWasmHashes: async () => ({ ...pinned, [BATCH]: "cd".repeat(32) }),
    }),
    (e: unknown) => e instanceof PinnedContractRefused && /batch payout contract/.test(e.message),
  );
});

test("batch contracts are found among the rules' scopes by their code", async () => {
  const rule = (id: number, contract: string): RuleView => ({
    id,
    name: `r${id}`,
    scope: { kind: "call", contract },
    validUntil: null,
    signers: [],
    policies: [],
  });
  const found = await detectBatchContracts(
    async () => ({ [BATCH]: BATCH_WASM_HASHES[0] as string, [C.nativeAsset]: "00".repeat(32) }),
    [rule(1, BATCH), rule(2, C.nativeAsset), rule(3, ACCOUNT)],
    ACCOUNT,
  );
  assert.deepEqual(found, [BATCH]);
});

/** A node that answers the account's rule reads, scripted by function name. */
function ruleNode(weights: { signer: ReturnType<typeof ed25519Signer>; weight: number }[]) {
  const signers = weights.map((w) => w.signer);
  const rule = xdr.ScVal.scvMap(
    [
      ["context_type", xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Default")])],
      ["id", xdr.ScVal.scvU32(0)],
      ["name", xdr.ScVal.scvString("multisig")],
      ["policies", xdr.ScVal.scvVec([new Address(C.weightedThresholdPolicy).toScVal()])],
      ["policy_ids", xdr.ScVal.scvVec([xdr.ScVal.scvU32(7)])],
      ["signer_ids", xdr.ScVal.scvVec(signers.map((_, i) => xdr.ScVal.scvU32(i)))],
      ["signers", xdr.ScVal.scvVec(signers.map(signerScVal))],
      ["valid_until", xdr.ScVal.scvVoid()],
    ].map(
      ([k, v]) =>
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k as string), val: v as xdr.ScVal }),
    ),
  );
  const weightMap = xdr.ScVal.scvMap(
    weights.map(
      (w) =>
        new xdr.ScMapEntry({
          key: signerScVal(w.signer),
          val: nativeToScVal(w.weight, { type: "u32" }),
        }),
    ),
  );
  const server = {
    getAccount: async () => ({
      accountId: () => Keypair.random().publicKey(),
      sequenceNumber: () => "1",
    }),
    simulateTransaction: async (tx: {
      operations: { func: { invokeContract: { functionName: Buffer } } }[];
    }) => {
      const fn = String(tx.operations[0]?.func.invokeContract.functionName);
      const retval =
        fn === "get_context_rules_count"
          ? xdr.ScVal.scvU32(1)
          : fn === "get_context_rule"
            ? rule
            : fn === "get_threshold"
              ? xdr.ScVal.scvU32(3)
              : weightMap;
      return { result: { retval, auth: [] }, events: [] };
    },
  } as unknown as rpc.Server;
  return server;
}

test("the rules reader keeps policy ids and reads a weighted policy's threshold and weights from the chain", async () => {
  const keys = [1, 2, 3].map((n) => ed25519Signer(C.ed25519Verifier, Buffer.alloc(32, n)));
  const server = ruleNode([
    { signer: keys[0] as never, weight: 2 },
    { signer: keys[1] as never, weight: 1 },
    { signer: keys[2] as never, weight: 1 },
  ]);
  const [rule] = await readAccountRules(
    server,
    TESTNET,
    {
      threshold: C.thresholdPolicy,
      weightedThreshold: C.weightedThresholdPolicy,
      spendingLimit: C.spendingLimitPolicy,
    },
    ACCOUNT,
    Keypair.random().publicKey(),
  );
  const p = rule?.policies[0];
  assert.equal(p?.kind, "weighted-threshold");
  assert.equal(p?.policyId, 7);
  assert.equal(p?.threshold, 3);
  assert.deepEqual(
    p?.weights?.map((w) => w.weight),
    [2, 1, 1],
  );
  assert.match(
    requirementText(rule as RuleView),
    /total weight of 3 \(the signers' weights add up to 4; as few as 2 of its 3 signers can reach it\)/,
  );
});

test("a read whose data has been archived says so instead of looking empty or failing without a reason", async () => {
  const server = {
    getAccount: async () => ({
      accountId: () => Keypair.random().publicKey(),
      sequenceNumber: () => "1",
    }),
    simulateTransaction: async () => ({
      result: { retval: xdr.ScVal.scvU32(1), auth: [] },
      restorePreamble: { minResourceFee: "4242" },
      events: [],
    }),
  } as unknown as rpc.Server;
  await assert.rejects(
    readAccountRules(
      server,
      TESTNET,
      {
        threshold: C.thresholdPolicy,
        weightedThreshold: C.weightedThresholdPolicy,
        spendingLimit: C.spendingLimitPolicy,
      },
      ACCOUNT,
      Keypair.random().publicKey(),
    ),
    /archived and must be restored first.*carried restore C.* --key NAME.*costs about 4242 stroops/,
  );
});

test("the contracts the decode needs hashes for are the pinned ones and everything the rules trust", () => {
  const rule: RuleView = {
    id: 1,
    name: "payout",
    scope: { kind: "call", contract: BATCH },
    validUntil: null,
    signers: [ed25519Signer(StrKey.encodeContract(Buffer.alloc(32, 9)), Buffer.alloc(32, 1))],
    policies: [{ address: StrKey.encodeContract(Buffer.alloc(32, 8)), kind: "unknown" }],
  };
  const list = contractsToCheck([rule], ACCOUNT);
  for (const c of PINNED_TESTNET_CONTRACTS) assert.ok(list.includes(c.address));
  for (const a of [
    ACCOUNT,
    BATCH,
    StrKey.encodeContract(Buffer.alloc(32, 9)),
    StrKey.encodeContract(Buffer.alloc(32, 8)),
  ]) {
    assert.ok(list.includes(a), a);
  }
});

test("a check that enforces a pin reads the code as it is now, never from the ten minute memory", async () => {
  const { proposal } = proposalFromFixture("smart-ed25519.json");
  const code: Record<string, string> = { ...pinned, [proposal.account]: proposal.wasmHash };
  const n = node(code);
  const server = Object.assign(n.server, {
    getLatestLedger: async () => ({ sequence: proposal.expiryLedger - 100 }),
  });
  // A decode reads the policy and remembers its code ...
  await readWasmHashes(server, [C.thresholdPolicy]);
  // ... and then the policy is swapped behind its address.
  code[C.thresholdPolicy] = "ee".repeat(32);
  assert.equal(
    (await readWasmHashes(server, [C.thresholdPolicy]))[C.thresholdPolicy],
    pinned[C.thresholdPolicy],
    "the memory still answers with the old code",
  );
  const options = {
    payer: Keypair.random().publicKey(),
    readRulePolicies: async () => [C.thresholdPolicy],
  };
  await assert.rejects(
    prepareExecution(server, proposal, [], options),
    (e: unknown) => e instanceof PinnedContractRefused && /policy .* now runs code/.test(e.message),
  );
  await assert.rejects(
    deploySmartAccount(server, TESTNET, Keypair.random(), {
      wasmHash: C.accountWasmHash,
      signers: [ed25519Signer(C.ed25519Verifier, Buffer.alloc(32, 5))],
      policies: [{ policy: C.thresholdPolicy, params: thresholdParams(1) }],
    }),
    PinnedContractRefused,
  );
});

test("a pinned contract that cannot be read says how an archived one is restored, at creation and at execution", () => {
  const [problem] = pinProblems([{ address: C.thresholdPolicy, role: "policy" }], {});
  assert.equal(problem?.kind, "unreadable");
  assert.match(
    problem?.message ?? "",
    new RegExp(`carried restore ${C.thresholdPolicy} --key NAME`),
  );
  assert.match(problem?.message ?? "", /rent page/);
  // The refusal every creation and execution path throws carries the same sentence.
  assert.match(new PinnedContractRefused(problem ? [problem] : []).message, /anyone can restore/);
});

test("a deployment whose reported address is not the one the deployer and salt decide is refused", () => {
  const deployer = Keypair.random().publicKey();
  const salt = new Uint8Array(32).fill(5);
  const expected = contractIdFromSalt(TESTNET.passphrase, deployer, salt);
  assert.equal(confirmDeployedAddress(TESTNET, deployer, salt, expected), expected);
  const other = contractIdFromSalt(TESTNET.passphrase, deployer, new Uint8Array(32).fill(6));
  assert.throws(
    () => confirmDeployedAddress(TESTNET, deployer, salt, other),
    new RegExp(`${other}.*${expected}`),
  );
});
