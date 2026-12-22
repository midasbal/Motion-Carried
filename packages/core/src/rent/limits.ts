import { type rpc, xdr } from "@stellar/stellar-sdk";
import type { RentOperation } from "./price.js";

/**
 * What the network allows one transaction, read from its configuration. An extension or a restore
 * does no computing, so the instruction limit never binds it; what binds it is how many entries it
 * names and how large the transaction is. The fee is not a limit: a fee above what the plain fee
 * field holds is carried by a fee-bump (see `soroban-send.ts`).
 */
export interface TransactionLimits {
  /** Entries in the footprint of one transaction, read and written together. */
  readonly footprintEntries: number;
  /** Entries one transaction may read from disk (an archived entry is read when it is restored). */
  readonly diskReadEntries: number;
  /** Entries one transaction may write. */
  readonly writeEntries: number;
  /** The size of one transaction, bytes. */
  readonly transactionBytes: number;
}

const settingKey = (id: xdr.ConfigSettingId): xdr.LedgerKey =>
  xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({ configSettingId: id }));

/** The network's per-transaction limits that bind an extension or a restore. */
export async function readTransactionLimits(
  server: Pick<rpc.Server, "getLedgerEntries">,
): Promise<TransactionLimits> {
  const res = await server.getLedgerEntries(
    settingKey(xdr.ConfigSettingId.configSettingContractLedgerCostV0),
    settingKey(xdr.ConfigSettingId.configSettingContractLedgerCostExtV0),
    settingKey(xdr.ConfigSettingId.configSettingContractBandwidthV0),
  );
  let cost: xdr.ConfigSettingContractLedgerCostV0 | undefined;
  let ext: xdr.ConfigSettingContractLedgerCostExtV0 | undefined;
  let bandwidth: xdr.ConfigSettingContractBandwidthV0 | undefined;
  for (const e of res.entries) {
    const v = e.val;
    if (v.type !== "configSetting") continue;
    const s = v.configSetting;
    if (s.type === "configSettingContractLedgerCostV0") cost = s.contractLedgerCost;
    else if (s.type === "configSettingContractLedgerCostExtV0") ext = s.contractLedgerCostExt;
    else if (s.type === "configSettingContractBandwidthV0") bandwidth = s.contractBandwidth;
  }
  if (!cost || !bandwidth) {
    throw new Error("The network did not return its per-transaction limits.");
  }
  return {
    // A network without the footprint setting counts reads and writes together against its two limits.
    footprintEntries:
      ext?.txMaxFootprintEntries ?? cost.txMaxDiskReadEntries + cost.txMaxWriteLedgerEntries,
    diskReadEntries: cost.txMaxDiskReadEntries,
    writeEntries: cost.txMaxWriteLedgerEntries,
    transactionBytes: bandwidth.txMaxSizeBytes,
  };
}

/** Room in a transaction for everything but the keys: the envelope, the operation, the Soroban data's resources, the signatures. */
const TRANSACTION_OVERHEAD_BYTES = 4096;

/**
 * Cut the keys, in order, into parts that each fit the limits: an extension names its entries in the
 * read-only footprint (limited by the footprint), a restore in the read-write footprint (limited
 * by the footprint, by the entries written and by the entries read from disk). A part also stays
 * within the transaction's size. Nothing about the fee: a part costs what it costs. The sizes of the
 * entries themselves (bytes read and written) are not known here; the simulation refuses a part
 * that is too heavy, and `packTransactions` halves it.
 */
export function packByLimits(
  operation: RentOperation,
  keys: readonly xdr.LedgerKey[],
  limits: TransactionLimits,
): xdr.LedgerKey[][] {
  const most =
    operation.kind === "extend"
      ? limits.footprintEntries
      : Math.min(limits.footprintEntries, limits.writeEntries, limits.diskReadEntries);
  const room = limits.transactionBytes - TRANSACTION_OVERHEAD_BYTES;
  const parts: xdr.LedgerKey[][] = [];
  let part: xdr.LedgerKey[] = [];
  let bytes = 0;
  for (const key of keys) {
    const size = key.toXDR().length;
    if (part.length > 0 && (part.length >= Math.max(1, most) || bytes + size > room)) {
      parts.push(part);
      part = [];
      bytes = 0;
    }
    part.push(key);
    bytes += size;
  }
  if (part.length > 0) parts.push(part);
  return parts;
}
