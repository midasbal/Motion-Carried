import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, type rpc, StrKey, xdr } from "@stellar/stellar-sdk";
import { TESTNET } from "../network.js";
import { ExecutionRefused } from "../refused.js";
import { address, i128, scStruct, sym, u32, vec, xdrString } from "../scval.js";
import { TESTNET_CONTRACTS as C } from "../testnet-contracts.js";
import { setterRuleProblems } from "./decode-governance.js";
import { prepareExecution } from "./execute.js";
import { assembleProposal, type SmartCall } from "./proposal.js";
import type { RuleView } from "./rules.js";
import { ed25519Signer, type SignerRef, signerScVal } from "./signers.js";

const raw = (n: number): Uint8Array => new Uint8Array(32).fill(n);
const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 1));
const three = [11, 12, 13].map((n) => ed25519Signer(C.ed25519Verifier, raw(n))) as SignerRef[];
const two = three.slice(0, 2);
const live = (signers: SignerRef[]): RuleView => ({
  id: 1,
  name: "payout XLM",
  scope: { kind: "call", contract: C.nativeAsset },
  validUntil: null,
  signers,
  policies: [{ address: C.thresholdPolicy, kind: "threshold", threshold: 2 }],
});
/** The rule struct as drafted: three signers, the threshold policy. */
const struct = scStruct({
  id: u32(1),
  name: xdrString("payout XLM"),
  signers: vec(three.map(signerScVal)),
  policies: vec([address(C.thresholdPolicy)]),
});
const setters: SmartCall[] = [
  {
    contract: C.thresholdPolicy,
    function: "set_threshold",
    args: [u32(2), struct, address(ACCOUNT)],
  },
  {
    contract: C.spendingLimitPolicy,
    function: "set_spending_limit",
    args: [i128(5_0000000n), struct, address(ACCOUNT)],
  },
  {
    contract: C.weightedThresholdPolicy,
    function: "set_signer_weight",
    args: [signerScVal(three[0] as SignerRef), u32(2), struct, address(ACCOUNT)],
  },
];
const viaExecute = (c: SmartCall): SmartCall => ({
  contract: ACCOUNT,
  function: "execute",
  args: [address(c.contract), sym(c.function), vec([...c.args])],
});

test("every policy setter is compared with the rule the account stores, directly and through execute", () => {
  for (const call of setters) {
    for (const c of [call, viaExecute(call)]) {
      assert.deepEqual(setterRuleProblems(c, [live(three)]), [], `${call.function} as drafted`);
      const stale = setterRuleProblems(c, [live(two)]);
      assert.match(stale.join(" "), /lists 3 signers where the account has 2/, call.function);
      assert.match(
        setterRuleProblems(c, []).join(" "),
        /the account no longer has rule 1/,
        call.function,
      );
    }
  }
});

const proposalOf = (call: SmartCall) => {
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(
      new xdr.SorobanAddressCredentials({
        address: new Address(ACCOUNT).toScAddress(),
        nonce: xdr.Int64.fromString("7"),
        signatureExpirationLedger: 5_000_000,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(call.contract).toScAddress(),
          functionName: call.function,
          args: [...call.args],
        }),
      ),
      subInvocations: [],
    }),
  });
  return assembleProposal({
    network: TESTNET,
    account: ACCOUNT,
    wasmHash: C.accountWasmHash,
    call,
    entry,
    ruleIds: [1],
  });
};

test("execution preparation refuses a setter whose rule is no longer the account's, for each setter", async () => {
  const server = {
    getLatestLedger: async () => ({ sequence: 4_999_000 }),
  } as unknown as rpc.Server;
  for (const call of setters) {
    for (const rules of [[live(two)], [live(three)]]) {
      const options = {
        payer: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
        readWasmHashes: async () => ({ [ACCOUNT]: C.accountWasmHash }),
        readRulePolicies: async () => [],
        readRules: async () => rules,
      };
      const run = prepareExecution(server, proposalOf(call), [], options);
      if (rules[0]?.signers.length === 2) {
        await assert.rejects(
          run,
          (e: unknown) =>
            e instanceof ExecutionRefused &&
            /lists 3 signers where the account has 2/.test(e.message),
          call.function,
        );
      } else {
        // As drafted the check passes; whatever refuses next (no node here) is not this check.
        await assert.rejects(
          run,
          (e: unknown) => !/not the rule the treasury stores/.test(String(e)),
        );
      }
    }
  }
});
