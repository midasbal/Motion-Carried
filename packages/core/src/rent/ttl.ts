import {
  Account,
  Contract,
  Operation,
  type rpc,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { fromHex } from "../bytes.js";
import type { NetworkConfig } from "../network.js";
import {
  type Dependency,
  daysOf,
  type EntryHealth,
  type EntryState,
  EXPIRING_SOON_LEDGERS,
} from "./types.js";

/**
 * An account that exists nowhere, used as the source of simulations that only read or price. A
 * simulation does not check the source account, so no key and no funded account is needed.
 */
export const SIMULATION_SOURCE = StrKey.encodeEd25519PublicKey(new Uint8Array(32).fill(1));

export const simulationAccount = (): Account => new Account(SIMULATION_SOURCE, "0");

/** What the network settles about how long entries live, read from its configuration. */
export interface ArchivalSettings {
  /** The longest an entry's TTL can be, in ledgers from the ledger it is set in. */
  readonly maxEntryTtl: number;
  readonly minTemporaryTtl: number;
  /** The TTL a new or restored persistent entry gets. */
  readonly minPersistentTtl: number;
}

/** The network's state archival settings. */
export async function readArchivalSettings(server: rpc.Server): Promise<ArchivalSettings> {
  const key = xdr.LedgerKey.configSetting(
    new xdr.LedgerKeyConfigSetting({
      configSettingId: xdr.ConfigSettingId.configSettingStateArchival,
    }),
  );
  const res = await server.getLedgerEntries(key);
  const val = res.entries[0]?.val;
  if (val?.type !== "configSetting" || val.configSetting.type !== "configSettingStateArchival") {
    throw new Error("The network did not return its state archival settings.");
  }
  const s = val.configSetting.stateArchivalSettings;
  return {
    maxEntryTtl: s.maxEntryTtl,
    minTemporaryTtl: s.minTemporaryTtl,
    minPersistentTtl: s.minPersistentTtl,
  };
}

/** The ledger key of a contract's instance entry. */
export const instanceKey = (contract: string): xdr.LedgerKey =>
  new Contract(contract).getFootprint();

export const codeKey = (hashHex: string): xdr.LedgerKey =>
  xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: fromHex(hashHex) as never }));

/** True for an entry that has rent: persistent contract data (instances included) and contract code. */
export function isRentKey(key: xdr.LedgerKey): boolean {
  if (key.type === "contractCode") return true;
  return key.type === "contractData" && key.contractData.durability.name === "persistent";
}

export interface LedgerReading {
  /** The ledger the answer is as of. */
  readonly ledger: number;
  /** Key (XDR base64) to the last ledger the live entry is valid for. Archived and missing entries are absent. */
  readonly liveUntil: ReadonlyMap<string, number>;
}

const CHUNK = 100;

/** Read the time to live of entries. The network answers for live entries only. */
export async function readLiveUntil(
  server: rpc.Server,
  keys: readonly xdr.LedgerKey[],
): Promise<LedgerReading> {
  const liveUntil = new Map<string, number>();
  let ledger = 0;
  for (let i = 0; i < keys.length; i += CHUNK) {
    const res = await server.getLedgerEntries(...keys.slice(i, i + CHUNK));
    ledger = Math.max(ledger, res.latestLedger);
    for (const e of res.entries) {
      if (e.liveUntilLedgerSeq !== undefined)
        liveUntil.set(e.key.toXDR("base64"), e.liveUntilLedgerSeq);
    }
  }
  if (keys.length === 0) ledger = (await server.getLatestLedger()).sequence;
  return { ledger, liveUntil };
}

/**
 * A simulation of restoring the keys. It succeeds for entries that are archived and also for live
 * ones, and fails for an entry that does not exist, which is why it is only asked about entries the
 * network did not return as live.
 */
export async function simulateRestore(
  server: rpc.Server,
  network: NetworkConfig,
  keys: readonly xdr.LedgerKey[],
): Promise<rpc.Api.SimulateTransactionResponse> {
  const tx = new TransactionBuilder(simulationAccount(), {
    fee: "100",
    networkPassphrase: network.passphrase,
  })
    .addOperation(Operation.restoreFootprint({}))
    .setSorobanData(new SorobanDataBuilder().setFootprint([], [...keys]).build())
    .setTimeout(30)
    .build();
  return server.simulateTransaction(tx);
}

/** What the network says of a restore simulation for an entry that exists nowhere. */
const NO_SUCH_ENTRY = /missing entry to restore/i;

/** The first line of a simulation's error: the rest is the host's trace. */
export const firstLine = (text: string): string => text.split("\n")[0] ?? text;

/**
 * Which of the keys (that are not live) can be restored: an archived entry can, an entry that never
 * existed (or was never kept) cannot. One simulation for all of them when it succeeds, else one
 * each. Only the network's own "missing entry" answer counts as "cannot": any other failure is
 * raised, because calling an entry missing on the strength of a busy node would be a false verdict.
 */
export async function restorableKeys(
  server: rpc.Server,
  network: NetworkConfig,
  keys: readonly xdr.LedgerKey[],
): Promise<Set<string>> {
  const out = new Set<string>();
  if (keys.length === 0) return out;
  const all = await simulateRestore(server, network, keys);
  if (!("error" in all)) {
    for (const k of keys) out.add(k.toXDR("base64"));
    return out;
  }
  if (!NO_SUCH_ENTRY.test(all.error)) {
    throw new Error(`The restore simulation failed: ${firstLine(all.error)}`);
  }
  if (keys.length === 1) return out;
  for (const k of keys) {
    const one = await simulateRestore(server, network, [k]);
    if (!("error" in one)) out.add(k.toXDR("base64"));
    else if (!NO_SUCH_ENTRY.test(one.error)) {
      throw new Error(`The restore simulation failed: ${firstLine(one.error)}`);
    }
  }
  return out;
}

/** The state of an entry from the days it has left. */
export const stateOfTtl = (ledgersLeft: number): EntryState =>
  ledgersLeft >= EXPIRING_SOON_LEDGERS ? "live" : "expiring";

export interface EntryReading {
  readonly ledger: number;
  readonly entries: readonly EntryHealth[];
}

/**
 * Where each dependency stands: live (with its time left), expiring soon, archived (not live and
 * restorable) or missing (neither). Reads the chain once for the live ones and simulates a restore
 * only for the rest.
 */
export async function readEntries(
  server: rpc.Server,
  network: NetworkConfig,
  deps: readonly Dependency[],
): Promise<EntryReading> {
  const keys = deps.map((d) => xdr.LedgerKey.fromXDR(d.keyXdr, "base64"));
  const { ledger, liveUntil } = await readLiveUntil(server, keys);
  const gone = keys.filter((k) => {
    const until = liveUntil.get(k.toXDR("base64"));
    return until === undefined || until < ledger;
  });
  const restorable = await restorableKeys(server, network, gone);
  const entries = deps.map((d): EntryHealth => {
    const until = liveUntil.get(d.keyXdr);
    if (until !== undefined && until >= ledger) {
      const left = until - ledger;
      return {
        ...d,
        state: stateOfTtl(left),
        liveUntil: until,
        ledgersLeft: left,
        daysLeft: daysOf(left),
      };
    }
    return { ...d, state: restorable.has(d.keyXdr) ? "archived" : "missing" };
  });
  return { ledger, entries };
}
