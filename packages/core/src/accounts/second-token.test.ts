import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, Asset, type rpc, StrKey, xdr } from "@stellar/stellar-sdk";
import { TESTNET } from "../network.js";
import { parseAsset, tokenContractOf } from "../payout/list.js";
import { TESTNET_CONTRACTS as C } from "../testnet-contracts.js";
import { buildCreatePlan, type CreateInput, planBody } from "./create-plan.js";
import { noDecimalsSentence, resolveSecondToken, SecondTokenRefused } from "./second-token.js";

const ISSUER = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 5));
const USD = new Asset("USD", ISSUER).contractId(TESTNET.passphrase);
const SIX = StrKey.encodeContract(Buffer.alloc(32, 7));
const TREASURY = StrKey.encodeContract(Buffer.alloc(32, 3));
const SILENT = StrKey.encodeContract(Buffer.alloc(32, 8));

/** A node: USD with seven decimals, a token of six decimals named TOKEN6, a treasury, and a contract that answers nothing. */
function node(): rpc.Server {
  const hashOf = (c: string): Buffer =>
    c === TREASURY ? Buffer.from(C.accountWasmHash, "hex") : Buffer.alloc(32, 9);
  return {
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => ({
      latestLedger: 1,
      entries: keys.flatMap((k): unknown[] => {
        if (k.type !== "contractData") return [];
        const contract = Address.fromScAddress(k.contractData.contract).toString();
        return [
          {
            key: k,
            liveUntilLedgerSeq: 100,
            val: xdr.LedgerEntryData.contractData(
              new xdr.ContractDataEntry({
                ext: xdr.ExtensionPoint.fromXDR(Buffer.alloc(4)),
                contract: k.contractData.contract,
                key: xdr.ScVal.scvLedgerKeyContractInstance(),
                durability: xdr.ContractDataDurability.persistent,
                val: xdr.ScVal.scvContractInstance(
                  new xdr.ScContractInstance({
                    executable: xdr.ContractExecutable.contractExecutableWasm(
                      hashOf(contract) as never,
                    ),
                    storage: null,
                  }),
                ),
              }),
            ),
          },
        ];
      }),
    }),
    simulateTransaction: async (tx: {
      operations: {
        func: { invokeContract: { contractAddress: xdr.ScAddress; functionName: Buffer } };
      }[];
    }) => {
      const call = tx.operations[0]?.func.invokeContract;
      const contract = Address.fromScAddress(call?.contractAddress as xdr.ScAddress).toString();
      const fn = String(call?.functionName);
      const answer =
        contract === USD && fn === "decimals"
          ? xdr.ScVal.scvU32(7)
          : contract === SIX && fn === "decimals"
            ? xdr.ScVal.scvU32(6)
            : contract === SIX && fn === "symbol"
              ? xdr.ScVal.scvString("TOKEN6")
              : undefined;
      return answer
        ? { minResourceFee: "1", events: [], result: { retval: answer, auth: [] } }
        : { error: "HostError: Error(WasmVm, MissingValue)", events: [] };
    },
    _simulateTransaction: async () => ({ error: "x" }),
  } as unknown as rpc.Server;
}

const ask = (token: string, limit = "5", noLimit = false) =>
  resolveSecondToken(node(), TESTNET, { token, limit, noLimit });

test("an issued asset means its asset contract and a contract address is read with its own decimals; the limit is written in those units", async () => {
  const usd = await ask(`USD:${ISSUER}`, "250.5");
  assert.equal(usd.contract, USD);
  assert.equal(usd.label, "USD");
  assert.equal(usd.decimals, 7);
  assert.equal(usd.limit, 2_505_000_000n);
  const six = await ask(SIX, "250.5");
  assert.equal(six.contract, SIX);
  assert.equal(six.label, "TOKEN6", "a token's own symbol names its rule");
  assert.equal(six.decimals, 6);
  assert.equal(six.limit, 250_500_000n);
  assert.equal((await ask(SIX, "", true)).limit, null);
  // The token goes through the same plan as the command line's --token: a payout rule of its own.
  const input: CreateInput = {
    network: "testnet",
    signers: [{ ref: { kind: "delegated", address: ISSUER } as never, label: "a" }],
    tokens: [
      { contract: C.nativeAsset, label: "XLM", decimals: 7, limit: 10n, periodLedgers: 17280 },
      six,
    ],
    deployer: { address: ISSUER, disposable: true },
  } as never;
  const plan = buildCreatePlan(input);
  const names = plan.rules.map((r) => r.name);
  assert.ok(names.includes("payout XLM") && names.includes("payout TOKEN6"), names.join(","));
  // The name the token gave itself is said to be unverified, beside its contract, where the plan is read.
  assert.equal(six.ownName, true);
  assert.equal(
    usd.ownName,
    undefined,
    "an asset's code is the network's, not the token's own claim",
  );
  const text = planBody(plan);
  assert.match(
    text,
    /"TOKEN6" is the token's own name for itself and is unverified; the contract above is what identifies the token/,
  );
  assert.equal(text.split("own name for itself").length - 1, 1, "only the token that named itself");
});

test("a token the plan cannot take is refused in one sentence: not a token, a treasury, XLM, a bad limit", async () => {
  const refused = async (token: string, limit?: string, noLimit?: boolean): Promise<string> => {
    try {
      await ask(token, limit, noLimit);
    } catch (e) {
      assert.ok(e instanceof SecondTokenRefused, String(e));
      return e.message;
    }
    throw new Error(`${token} was taken`);
  };
  assert.equal(await refused(SILENT), noDecimalsSentence(SILENT));
  assert.match(await refused(TREASURY), /is a treasury, not a token/);
  assert.match(await refused("XLM"), /XLM is already in the plan/);
  assert.match(await refused(C.nativeAsset), /XLM is already in the plan/);
  // An issued asset whose contract is not deployed says what the command line says of its address.
  assert.equal(
    await refused(`XLM:${ISSUER}`),
    noDecimalsSentence(tokenContractOf(parseAsset(`XLM:${ISSUER}`), TESTNET.passphrase)),
  );
  assert.match(await refused("nonsense"), /is not a token: write a token contract address/);
  assert.match(await refused(SIX, "1.12345678"), /limit/i);
  assert.match(await refused(SIX, ""), /Give the most a payout rule lets through/);
  assert.match(await refused(SIX, "5", true), /not both/);
  for (const text of [await refused(SILENT), await refused(TREASURY), await refused("XLM")])
    assert.equal(text.includes("\n"), false, "one sentence, one line");
});
