import assert from "node:assert/strict";
import test from "node:test";
import { TESTNET_POLICIES } from "../accounts/template.js";
import { TESTNET } from "../network.js";
import { TESTNET_READ_SOURCE } from "../testnet.js";
import { AccountNotFound, readClassicState, readSmartState } from "./state.js";

const CONTRACT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const ACCOUNT = "GAIH3ULLFQ4DGSECF2AR555KZ4KNDGEKN4AFI4SU2M7B43MGK3QJZNSR";

const horizonThatSays = (error: unknown) =>
  ({
    loadAccount: async () => {
      throw error;
    },
  }) as never;

test("an account that does not exist is its own answer, not a network failure", async () => {
  const notFound = Object.assign(new Error("Not Found"), { response: { status: 404 } });
  await assert.rejects(
    readClassicState(horizonThatSays(notFound), ACCOUNT),
    (e: unknown) =>
      e instanceof AccountNotFound && /does not exist on the network yet/.test(e.message),
  );
  // Every other failure stays what it was, so the caller can tell a missing account from a down network.
  await assert.rejects(
    readClassicState(horizonThatSays(new TypeError("fetch failed")), ACCOUNT),
    (e: unknown) => !(e instanceof AccountNotFound) && /fetch failed/.test(String(e)),
  );
});

test("a contract that has no instance on the ledger is reported as not existing", async () => {
  const rpc = {
    getLedgerEntries: async () => ({ entries: [] }),
    getLatestLedger: async () => ({ sequence: 10 }),
  } as never;
  await assert.rejects(
    readSmartState(rpc, TESTNET, CONTRACT, TESTNET_READ_SOURCE, TESTNET_POLICIES, {}),
    (e: unknown) =>
      e instanceof AccountNotFound && /No contract exists at this address/.test(e.message),
  );
});

test("a failure of the ledger read itself is not mistaken for a missing contract", async () => {
  const rpc = {
    getLedgerEntries: async () => {
      throw new TypeError("fetch failed");
    },
    getLatestLedger: async () => ({ sequence: 10 }),
  } as never;
  await assert.rejects(
    readSmartState(rpc, TESTNET, CONTRACT, TESTNET_READ_SOURCE, TESTNET_POLICIES, {}),
    (e: unknown) => !(e instanceof AccountNotFound),
  );
});

test("a read that only shows the state leaves out the spending of a rule it could not read, and a payout read still fails", async () => {
  const { xdr } = await import("@stellar/stellar-sdk");
  const { Contract } = await import("@stellar/stellar-sdk");
  const wasm = new Uint8Array(32).fill(7);
  const instance = xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: new Contract(CONTRACT).address().toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
      val: xdr.ScVal.scvContractInstance(
        new xdr.ScContractInstance({
          executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.from(wasm)),
          storage: null,
        }),
      ),
    }),
  );
  const server = {
    getLedgerEntries: async () => ({ entries: [{ key: "", val: instance }] }),
    getLatestLedger: async () => ({ sequence: 1000, closeTime: "1800000000" }),
    getAccount: async () => {
      throw new TypeError("fetch failed");
    },
    simulateTransaction: async () => {
      throw new TypeError("fetch failed");
    },
  };
  const rule = {
    id: 2,
    name: "payout",
    scope: { kind: "default" as const },
    validUntil: null,
    signers: [],
    signerIds: [],
    policies: [
      {
        address: CONTRACT,
        kind: "spending-limit" as const,
        limit: 10n,
        periodLedgers: 100,
        policyId: 1,
      },
    ],
  };
  const opts = { rules: Promise.resolve([rule]) };
  await assert.rejects(
    readSmartState(server as never, TESTNET, CONTRACT, TESTNET_READ_SOURCE, TESTNET_POLICIES, opts),
    /fetch failed/,
  );
  const shown = await readSmartState(
    server as never,
    TESTNET,
    CONTRACT,
    TESTNET_READ_SOURCE,
    TESTNET_POLICIES,
    { ...opts, headroomMayFail: true },
  );
  assert.deepEqual(shown.headroom, {}, "the rule's spending is left out, not guessed");
});
