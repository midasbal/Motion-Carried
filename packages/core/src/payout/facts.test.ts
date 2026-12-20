import assert from "node:assert/strict";
import { test } from "node:test";
import { type rpc, SorobanDataBuilder, StrKey, xdr } from "@stellar/stellar-sdk";
import { TESTNET } from "../network.js";
import { ArchivedEntryError } from "../rent/archived.js";
import { readContractDecimals } from "./facts.js";

const TOKEN = StrKey.encodeContract(Buffer.alloc(32, 4));
const SOURCE = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(1));

const archivedData = (): string =>
  new SorobanDataBuilder()
    .setFootprint(
      [],
      [xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.alloc(32, 7) }))],
    )
    .build()
    .toXDR("base64");

test("a token whose entries are archived is a restore to do, not a token that does not answer", async () => {
  const archived = {
    simulateTransaction: async () => ({
      error: "HostError: Error(Storage, ExceededLimit)",
      events: [],
    }),
    _simulateTransaction: async () => ({
      error: "x",
      restorePreamble: { minResourceFee: "100", transactionData: archivedData() },
    }),
  } as unknown as rpc.Server;
  await assert.rejects(
    readContractDecimals(archived, TESTNET, SOURCE, TOKEN),
    (e: unknown) =>
      e instanceof ArchivedEntryError && e.restoreCommand.startsWith("carried restore"),
  );
  const silent = {
    simulateTransaction: async () => ({
      error: "HostError: Error(WasmVm, MissingValue)",
      events: [],
    }),
    _simulateTransaction: async () => ({ error: "x" }),
  } as unknown as rpc.Server;
  assert.equal(await readContractDecimals(silent, TESTNET, SOURCE, TOKEN), undefined);
  const answering = {
    simulateTransaction: async () => ({
      minResourceFee: "1",
      events: [],
      result: { retval: xdr.ScVal.scvU32(6), auth: [] },
    }),
  } as unknown as rpc.Server;
  assert.equal(await readContractDecimals(answering, TESTNET, SOURCE, TOKEN), 6);
});
