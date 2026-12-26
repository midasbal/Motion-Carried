import assert from "node:assert/strict";
import { test } from "node:test";
import { Address, Asset, type rpc, SorobanDataBuilder, StrKey, xdr } from "@stellar/stellar-sdk";
import { pinnedContract } from "../accounts/registry.js";
import { ed25519Signer, signerScVal } from "../accounts/signers.js";
import { MAINNET, type NetworkConfig, TESTNET } from "../network.js";
import { TESTNET_CONTRACTS as C } from "../testnet-contracts.js";
import { ArchivedEntryError } from "./archived.js";
import { listDependencies } from "./dependencies.js";
import { verdictOf } from "./health.js";
import { instanceKey } from "./ttl.js";
import type { EntryHealth } from "./types.js";

const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 1));
const ACCOUNT_CODE = "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1";
const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 4));
const OTHER_TOKEN = StrKey.encodeContract(Buffer.alloc(32, 6));
const UNKNOWN = StrKey.encodeContract(Buffer.alloc(32, 7));
const UNKNOWN_CODE = "ee".repeat(32);

/** The SAC key of a holder's balance, as the token stores it. */
const balanceKey = (token: string, holder: string): xdr.LedgerKey =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(token).toScAddress(),
      key: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Balance"), new Address(holder).toScVal()]),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );

const ruleValue = xdr.ScVal.scvMap(
  [
    ["context_type", xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Default")])],
    ["id", xdr.ScVal.scvU32(0)],
    ["name", xdr.ScVal.scvString("multisig")],
    ["policies", xdr.ScVal.scvVec([new Address(C.thresholdPolicy).toScVal()])],
    ["policy_ids", xdr.ScVal.scvVec([xdr.ScVal.scvU32(1)])],
    ["signer_ids", xdr.ScVal.scvVec([xdr.ScVal.scvU32(0)])],
    [
      "signers",
      xdr.ScVal.scvVec([signerScVal(ed25519Signer(C.ed25519Verifier, Buffer.alloc(32, 5)))]),
    ],
    ["valid_until", xdr.ScVal.scvVoid()],
  ].map(
    ([k, v]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k as string), val: v as xdr.ScVal }),
  ),
);

interface Chain {
  /** The code each contract runs, or "sac"; a contract missing from here is not live. */
  contracts: Record<string, string>;
  /** Tokens the treasury has a live balance entry in. */
  held: string[];
  /** The answer to a call, by `contract:function`: an error text makes the simulation fail. */
  fail?: Record<string, string>;
}

/** A node that answers the reads a health check makes, and records what it was asked. */
function chain(c: Chain, delayMs = 0) {
  const asked = { calls: [] as string[], inFlight: 0, peak: 0, accountLoads: 0 };
  const server = {
    getAccount: async () => {
      asked.accountLoads++;
      throw new Error("a read must not load an account");
    },
    getLatestLedger: async () => ({ sequence: 1_000_000 }),
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => ({
      latestLedger: 1_000_000,
      entries: keys.flatMap((k): unknown[] => {
        if (k.type !== "contractData") return [];
        const contract = Address.fromScAddress(k.contractData.contract).toString();
        if (k.contractData.key.type === "scvLedgerKeyContractInstance") {
          const code = c.contracts[contract];
          if (code === undefined) return [];
          return [
            {
              key: k,
              liveUntilLedgerSeq: 1_000_000 + 100 * 17_280,
              val: xdr.LedgerEntryData.contractData(
                new xdr.ContractDataEntry({
                  ext: xdr.ExtensionPoint.fromXDR(Buffer.alloc(4)),
                  contract: k.contractData.contract,
                  key: xdr.ScVal.scvLedgerKeyContractInstance(),
                  durability: xdr.ContractDataDurability.persistent,
                  val: xdr.ScVal.scvContractInstance(
                    new xdr.ScContractInstance({
                      executable:
                        code === "sac"
                          ? xdr.ContractExecutable.contractExecutableStellarAsset()
                          : xdr.ContractExecutable.contractExecutableWasm(
                              Buffer.from(code, "hex") as never,
                            ),
                      storage: null,
                    }),
                  ),
                }),
              ),
            },
          ];
        }
        const isHeld = c.held.some(
          (t) => balanceKey(t, ACCOUNT).toXDR("base64") === k.toXDR("base64"),
        );
        return isHeld ? [{ key: k, val: {}, liveUntilLedgerSeq: 1_000_000 + 28 * 17_280 }] : [];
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
      asked.calls.push(`${contract}:${fn}`);
      asked.inFlight++;
      asked.peak = Math.max(asked.peak, asked.inFlight);
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      asked.inFlight--;
      const failure = c.fail?.[`${contract}:${fn}`] ?? c.fail?.[`*:${fn}`];
      if (failure !== undefined) return { error: failure, events: [] };
      if (c.contracts[contract] === undefined) {
        return { error: "HostError: Error(Storage, MissingValue)", events: [] };
      }
      if (fn === "balance") {
        const data = new SorobanDataBuilder().setFootprint(
          [instanceKey(contract), balanceKey(contract, ACCOUNT)],
          [],
        );
        return {
          minResourceFee: "1",
          transactionData: data,
          events: [],
          result: {
            retval: xdr.ScVal.scvI128(
              new xdr.Int128Parts({
                hi: xdr.Int64.fromString("0"),
                lo: xdr.Uint64.fromString("5"),
              }),
            ),
            auth: [],
          },
        };
      }
      const retval =
        fn === "get_context_rules_count"
          ? xdr.ScVal.scvU32(1)
          : fn === "get_context_rule"
            ? ruleValue
            : fn === "get_threshold"
              ? xdr.ScVal.scvU32(2)
              : xdr.ScVal.scvVoid();
      return {
        minResourceFee: "1",
        transactionData: new SorobanDataBuilder().setFootprint([instanceKey(contract)], []),
        events: [],
        result: { retval, auth: [] },
      };
    },
    _simulateTransaction: async () => ({ id: "1", latestLedger: 1_000_000 }),
  } as unknown as rpc.Server;
  return { server, asked };
}

const smartChain = (over: Partial<Chain> = {}): Chain => ({
  contracts: {
    [ACCOUNT]: ACCOUNT_CODE,
    [C.thresholdPolicy]: pinnedContract(C.thresholdPolicy)?.wasmHash as string,
    [C.ed25519Verifier]: pinnedContract(C.ed25519Verifier)?.wasmHash as string,
    [C.nativeAsset]: "sac",
    [TOKEN]: "sac",
    [OTHER_TOKEN]: "sac",
  },
  held: [C.nativeAsset],
  ...over,
});

const keysOf = (l: { dependencies: readonly { keyXdr: string }[] }): Set<string> =>
  new Set(l.dependencies.map((d) => d.keyXdr));

test("the treasury's balance entry in the native asset is a dependency, named, and its token is reported as checked", async () => {
  const { server } = chain(smartChain());
  const list = await listDependencies(server, TESTNET, ACCOUNT);
  assert.equal(list.smart, true);
  const balance = list.dependencies.find((d) => d.role === "balance");
  assert.equal(balance?.label, "native asset contract (XLM) balance of the treasury");
  assert.equal(balance?.kind, "contract-data");
  assert.ok(keysOf(list).has(balanceKey(C.nativeAsset, ACCOUNT).toXDR("base64")));
  assert.deepEqual(
    list.tokens.map((t) => [t.label, t.held]),
    [["native asset contract (XLM)", true]],
  );
  assert.deepEqual(list.unchecked, []);
});

test("a token the caller names is checked too, and a token the treasury holds none of is said so and left out", async () => {
  const { server } = chain(smartChain({ held: [C.nativeAsset, TOKEN] }));
  const list = await listDependencies(server, TESTNET, ACCOUNT, { tokens: [TOKEN, OTHER_TOKEN] });
  assert.ok(keysOf(list).has(balanceKey(TOKEN, ACCOUNT).toXDR("base64")));
  assert.ok(!keysOf(list).has(balanceKey(OTHER_TOKEN, ACCOUNT).toXDR("base64")));
  assert.ok(!list.dependencies.some((d) => d.address === OTHER_TOKEN));
  assert.deepEqual(
    list.tokens.map((t) => t.held),
    [true, true, false],
  );
  assert.ok(list.notes.some((n) => /holds no token contract C.*: it has no balance entry/.test(n)));
  // Not holding a token is not a gap in the check.
  assert.deepEqual(list.unchecked, []);
});

test("the native asset is the one of the network asked about, so a mainnet read names the mainnet one", async () => {
  const mainnetNative = Asset.native().contractId(MAINNET.passphrase);
  const world = smartChain({ held: [] });
  world.contracts[mainnetNative] = "sac";
  const { server, asked } = chain(world);
  const list = await listDependencies(server, MAINNET as NetworkConfig, ACCOUNT);
  assert.equal(list.tokens[0]?.contract, mainnetNative);
  assert.equal(asked.accountLoads, 0, "a read loads no account, on any network");
});

test("a treasury whose balance entry is archived is listed with it and the read is flagged as incomplete", async () => {
  const world = smartChain();
  const archived = {
    restorePreamble: {
      minResourceFee: "9",
      transactionData: new SorobanDataBuilder().setFootprint(
        [],
        [balanceKey(C.nativeAsset, ACCOUNT)],
      ),
    },
  };
  const { server } = chain(world);
  const plain = server.simulateTransaction.bind(server);
  (server as unknown as { simulateTransaction: unknown }).simulateTransaction = async (
    tx: Parameters<typeof plain>[0],
    ...rest: unknown[]
  ) => {
    const fn = String(
      (tx as unknown as { operations: { func: { invokeContract: { functionName: Buffer } } }[] })
        .operations[0]?.func.invokeContract.functionName,
    );
    if (fn === "balance") {
      return {
        minResourceFee: "1",
        events: [],
        result: { retval: xdr.ScVal.scvVoid(), auth: [] },
        ...archived,
      };
    }
    return (plain as (...a: unknown[]) => unknown)(tx, ...rest);
  };
  const list = await listDependencies(server, TESTNET, ACCOUNT);
  assert.ok(keysOf(list).has(balanceKey(C.nativeAsset, ACCOUNT).toXDR("base64")));
  assert.equal(list.unchecked.length, 1);
  assert.match(
    list.unchecked[0] ?? "",
    /balance in native asset contract \(XLM\): its entries are archived/,
  );
});

// ------------------------------------------------------------------ what counts as "not a smart account"

test("a Stellar Asset Contract is listed by its own instance and no account function is called on it", async () => {
  const { server, asked } = chain(smartChain());
  const list = await listDependencies(server, TESTNET, C.nativeAsset);
  assert.equal(list.smart, false);
  assert.deepEqual(asked.calls, []);
  assert.ok(list.notes.some((n) => /Stellar Asset Contract, not a smart account/.test(n)));
});

test("a known account whose rules cannot be read is an error, never taken for something that is not an account", async () => {
  const { server } = chain(
    smartChain({
      fail: { [`${ACCOUNT}:get_context_rules_count`]: "HostError: Error(Storage, ExceededLimit)" },
    }),
  );
  await assert.rejects(
    listDependencies(server, TESTNET, ACCOUNT),
    /get_context_rules_count could not be read/,
  );
});

test("a contract of other code is not an account only when the host says it has no such function", async () => {
  const missing = chain(
    smartChain({
      contracts: { ...smartChain().contracts, [UNKNOWN]: UNKNOWN_CODE },
      fail: { [`${UNKNOWN}:get_context_rules_count`]: "HostError: Error(WasmVm, MissingValue)" },
    }),
  );
  const list = await listDependencies(missing.server, TESTNET, UNKNOWN);
  assert.equal(list.smart, false);
  assert.ok(list.notes.some((n) => /does not answer as a smart account/.test(n)));

  const other = chain(
    smartChain({
      contracts: { ...smartChain().contracts, [UNKNOWN]: UNKNOWN_CODE },
      fail: { [`${UNKNOWN}:get_context_rules_count`]: "HostError: Error(Value, InvalidInput)" },
    }),
  );
  await assert.rejects(listDependencies(other.server, TESTNET, UNKNOWN), /could not be read/);
});

// ------------------------------------------------------------------ what could not be read

const entry = (state: EntryHealth["state"], daysLeft: number): EntryHealth => ({
  label: "x",
  role: "policy",
  kind: "contract-instance",
  keyXdr: `k${state}${daysLeft}`,
  state,
  liveUntil: 1_000_000 + daysLeft * 17_280,
  ledgersLeft: daysLeft * 17_280,
  daysLeft,
});

test("a balance read that fails is a named note, and the verdict says incomplete instead of healthy", async () => {
  const { server } = chain(
    smartChain({
      fail: { [`${C.nativeAsset}:balance`]: "HostError: Error(WasmVm, InvalidAction)" },
    }),
  );
  const list = await listDependencies(server, TESTNET, ACCOUNT);
  assert.equal(list.smart, true);
  assert.equal(list.unchecked.length, 1);
  assert.match(
    list.unchecked[0] ?? "",
    /^the balance in native asset contract \(XLM\) could not be read/,
  );
  assert.equal(list.tokens[0]?.held, undefined);
  const verdict = verdictOf([entry("live", 100)], {
    ledger: 1_000_000,
    ms: Date.UTC(2026, 11, 19),
    ledgerSeconds: 5,
    target: ACCOUNT,
    unchecked: list.unchecked,
  });
  assert.equal(verdict.kind, "incomplete");
  assert.match(
    verdict.line,
    /^incomplete: the 1 entry listed has at least 100 days left \(earliest ends 2027-03-29\), but 1 part could not be read/,
  );
  // The same trouble beside a real problem keeps the real problem's name and says the list is short.
  const worse = verdictOf([entry("expiring", 5)], {
    ledger: 1_000_000,
    ms: Date.UTC(2026, 11, 19),
    ledgerSeconds: 5,
    target: ACCOUNT,
    unchecked: list.unchecked,
  });
  assert.equal(worse.kind, "needs-extending");
  assert.match(worse.line, /; the list is incomplete, see the notes$/);
});

test("a healthy verdict names the tokens whose balance was checked and says other tokens were not", () => {
  const v = verdictOf([entry("live", 100)], {
    ledger: 1_000_000,
    ms: Date.UTC(2026, 11, 19),
    ledgerSeconds: 5,
    target: ACCOUNT,
    tokens: ["native asset contract (XLM)"],
  });
  assert.equal(v.kind, "healthy");
  assert.match(
    v.line,
    /Balance entries checked in: native asset contract \(XLM\); the treasury's balance in any other token was not checked$/,
  );
});

test("reads run a few at a time, never all at once", async () => {
  const tokens = Array.from({ length: 30 }, (_, i) => i + 1).map((n) =>
    StrKey.encodeContract(Buffer.alloc(32, 20 + n)),
  );
  const world = smartChain();
  for (const t of tokens) world.contracts[t] = "sac";
  const { server, asked } = chain(world, 5);
  const list = await listDependencies(server, TESTNET, ACCOUNT, { tokens });
  assert.equal(list.tokens.length, 31);
  assert.ok(asked.peak > 1, "reads overlap");
  assert.ok(asked.peak <= 16, `at most 16 at once, saw ${asked.peak}`);
});

test("a treasury whose own entries are archived lists what the network names and flags the list as incomplete", async () => {
  const { server } = chain(smartChain());
  const code = xdr.LedgerKey.contractCode(
    new xdr.LedgerKeyContractCode({ hash: Buffer.alloc(32, 0xaa) }),
  );
  (server as unknown as { simulateTransaction: unknown }).simulateTransaction = async () => ({
    minResourceFee: "1",
    events: [],
    result: { retval: xdr.ScVal.scvU32(1), auth: [] },
    restorePreamble: {
      minResourceFee: "4242",
      transactionData: new SorobanDataBuilder().setFootprint([], [code]),
    },
  });
  const list = await listDependencies(server, TESTNET, ACCOUNT);
  assert.ok(list.archived instanceof ArchivedEntryError);
  assert.equal(list.smart, false);
  assert.ok(keysOf(list).has(code.toXDR("base64")));
  assert.equal(list.unchecked.length, 1);
});
