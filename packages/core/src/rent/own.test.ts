import assert from "node:assert/strict";
import { test } from "node:test";
import { Account, Keypair, type rpc, SorobanDataBuilder, StrKey, xdr } from "@stellar/stellar-sdk";
import { MAINNET, TESTNET } from "../network.js";
import { extendOwnEntries, isOwnEntry } from "./own.js";
import { codeKey, instanceKey } from "./ttl.js";
import type { Dependency } from "./types.js";

const DAY = 17_280;
const ACCOUNT = StrKey.encodeContract(Buffer.alloc(32, 1));
const BATCH = StrKey.encodeContract(Buffer.alloc(32, 3));
const POLICY = StrKey.encodeContract(Buffer.alloc(32, 2));
const CODE = "5a".repeat(32);
const payer = Keypair.random();
const x = (k: xdr.LedgerKey): string => k.toXDR("base64");

const dep = (over: Partial<Dependency>): Dependency => ({
  label: "x",
  role: "account",
  kind: "contract-instance",
  keyXdr: "k",
  ...over,
});

test("what a creation wrote is the treasury's own to keep alive: its instance, stored data and its batch contract, never code or shared contracts", () => {
  assert.equal(isOwnEntry(dep({ address: ACCOUNT }), ACCOUNT), true);
  assert.equal(isOwnEntry(dep({ kind: "contract-data", address: POLICY }), ACCOUNT), true);
  assert.equal(isOwnEntry(dep({ kind: "contract-code", codeHash: CODE }), ACCOUNT), false);
  assert.equal(isOwnEntry(dep({ address: POLICY }), ACCOUNT), false);
  assert.equal(
    isOwnEntry(dep({ address: BATCH }), ACCOUNT),
    false,
    "a batch contract it did not deploy",
  );
  assert.equal(isOwnEntry(dep({ address: BATCH }), ACCOUNT, BATCH), true);
});

/** A chain with one contract (not a smart account) whose instance is short of the horizon. */
function world(days: { instance: number; code: number }) {
  const w = {
    ledger: 2_000_000,
    live: new Map<string, number>([
      [x(instanceKey(ACCOUNT)), 2_000_000 + days.instance * DAY],
      [x(codeKey(CODE)), 2_000_000 + days.code * DAY],
    ]),
    sent: [] as string[],
    extendTo: [] as number[],
    server: undefined as unknown as rpc.Server,
  };
  w.server = {
    getLatestLedger: async () => ({ sequence: w.ledger }),
    getAccount: async () => new Account(payer.publicKey(), "7"),
    getFeeStats: async () => ({ sorobanInclusionFee: { p90: "100" } }),
    getLedgerEntries: async (...keys: xdr.LedgerKey[]) => ({
      latestLedger: w.ledger,
      entries: keys.flatMap((k): unknown[] => {
        if (k.type === "configSetting") {
          return [
            {
              key: k,
              val: {
                type: "configSetting",
                configSetting: {
                  type: "configSettingStateArchival",
                  stateArchivalSettings: {
                    maxEntryTtl: 3_110_400,
                    minTemporaryTtl: 720,
                    minPersistentTtl: 120_960,
                  },
                },
              },
            },
          ];
        }
        const until = w.live.get(x(k));
        if (until === undefined) return [];
        if (k.type !== "contractData") return [{ key: k, val: {}, liveUntilLedgerSeq: until }];
        return [
          {
            key: k,
            liveUntilLedgerSeq: until,
            val: xdr.LedgerEntryData.contractData(
              new xdr.ContractDataEntry({
                ext: xdr.ExtensionPoint.fromXDR(Buffer.alloc(4)),
                contract: k.contractData.contract,
                key: xdr.ScVal.scvLedgerKeyContractInstance(),
                durability: xdr.ContractDataDurability.persistent,
                val: xdr.ScVal.scvContractInstance(
                  new xdr.ScContractInstance({
                    executable: xdr.ContractExecutable.contractExecutableWasm(
                      Buffer.from(CODE, "hex") as never,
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
      toEnvelope(): {
        v1: {
          tx: {
            operations: { body: { type: string } }[];
            ext: { sorobanData: xdr.SorobanTransactionData };
          };
        };
      };
    }) => {
      const env = tx.toEnvelope().v1.tx;
      if (env.operations[0]?.body.type === "invokeHostFunction") {
        return { error: "HostError: Error(WasmVm, MissingValue)", events: [] };
      }
      return {
        minResourceFee: "2000",
        transactionData: new SorobanDataBuilder(env.ext.sorobanData),
        events: [],
      };
    },
    _simulateTransaction: async () => ({ id: "1", latestLedger: w.ledger }),
    sendTransaction: async (tx: {
      hash(): Uint8Array;
      toEnvelope(): {
        v1: {
          tx: {
            operations: { body: { extendFootprintTtlOp?: { extendTo: number } } }[];
            ext: { sorobanData: xdr.SorobanTransactionData };
          };
        };
      };
    }) => {
      const hash = Buffer.from(tx.hash()).toString("hex");
      w.sent.push(hash);
      const env = tx.toEnvelope().v1.tx;
      const to = env.operations[0]?.body.extendFootprintTtlOp?.extendTo ?? 0;
      w.extendTo.push(to);
      w.ledger += 2;
      for (const k of env.ext.sorobanData.resources.footprint.readOnly)
        w.live.set(x(k), w.ledger + to);
      return { status: "PENDING", hash };
    },
    getTransaction: async () => ({
      status: "SUCCESS",
      ledger: w.ledger,
      resultXdr: { feeCharged: 99n },
    }),
  } as unknown as rpc.Server;
  return w;
}

test("a created treasury's own entries are extended to the horizon and the shared ones are shown, not paid for", async () => {
  const w = world({ instance: 7, code: 12 });
  const sent: number[] = [];
  const out = await extendOwnEntries(w.server, TESTNET, payer, ACCOUNT, {
    days: 90,
    onSent: (_s, i) => void sent.push(i),
  });
  assert.equal(out.days, 90);
  assert.equal(out.plan.entries.length, 1, "only the instance is the treasury's own here");
  assert.equal(out.plan.entries[0]?.address, ACCOUNT);
  assert.equal(w.sent.length, 1);
  assert.equal(w.extendTo[0], 90 * DAY);
  assert.deepEqual(sent, [0]);
  assert.equal(out.result?.short.length, 0);
  assert.equal(out.shared.length, 1);
  assert.equal(out.shared[0]?.kind, "contract-code");
  assert.ok(
    (out.shared[0]?.daysLeft ?? 0) < 13,
    "the shared code keeps its own days: nothing was paid for it",
  );
  assert.match(out.until ?? "", /^\d{4}-\d{2}-\d{2}$/);
});

test("entries that already have the horizon are left alone and nothing is sent", async () => {
  const w = world({ instance: 120, code: 12 });
  const out = await extendOwnEntries(w.server, TESTNET, payer, ACCOUNT, { days: 90 });
  assert.equal(out.plan.entries.length, 0);
  assert.equal(out.result, undefined);
  assert.equal(w.sent.length, 0);
});

test("mainnet is never signed for, and nothing is sent before the refusal", async () => {
  const w = world({ instance: 7, code: 12 });
  await assert.rejects(
    extendOwnEntries(w.server, MAINNET, payer, ACCOUNT, { days: 90 }),
    /only reads from mainnet/,
  );
  assert.equal(w.sent.length, 0);
});
