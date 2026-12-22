import { Address, type rpc, xdr } from "@stellar/stellar-sdk";
import { LEDGERS_PER_DAY } from "../accounts/template.js";
import type { NetworkConfig } from "../network.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import { packTransactions } from "./price.js";
import { readLiveUntil } from "./ttl.js";

/** What the network charges for rent now, measured, in stroops. */
export interface ExtendRate {
  /** For one entry, for each day it is kept longer. */
  readonly perEntryPerDay: bigint;
  /** What one extension transaction costs besides that. */
  readonly fixed: bigint;
}

/**
 * The price of keeping an entry longer, from two simulated extensions of a shared entry that is
 * live (the threshold policy contract's instance): to a day and to eleven days past what it has,
 * the difference of the two being ten days. The rent price moves with the network (a day of one
 * entry cost 0.0041 XLM when this was first measured and about 0.12 XLM on 22 December 2026), so a
 * plan that must say what an extension costs measures it now. Undefined when it cannot be measured
 * (the entry is at the network's longest keeping, or the node did not answer): the caller then
 * says its figure is only an estimate.
 */
export async function measureExtendRate(
  server: rpc.Server,
  network: NetworkConfig,
): Promise<ExtendRate | undefined> {
  try {
    const key = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(TESTNET_CONTRACTS.thresholdPolicy).toScAddress(),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent,
      }),
    );
    const read = await readLiveUntil(server, [key]);
    const until = read.liveUntil.get(key.toXDR("base64"));
    if (until === undefined) return undefined;
    const left = until - read.ledger;
    const price = async (days: number): Promise<bigint> => {
      const txs = await packTransactions(
        server,
        network,
        { kind: "extend", extendTo: left + days * LEDGERS_PER_DAY },
        [key],
      );
      return txs.reduce((a, t) => a + t.total, 0n);
    };
    const [one, eleven] = [await price(1), await price(11)];
    const perDay = (eleven - one) / 10n;
    if (perDay <= 0n) return undefined;
    return { perEntryPerDay: perDay, fixed: one - perDay > 0n ? one - perDay : 0n };
  } catch {
    return undefined;
  }
}
