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
