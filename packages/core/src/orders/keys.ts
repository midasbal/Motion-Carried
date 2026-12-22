import { Address, xdr } from "@stellar/stellar-sdk";
import { sym, u32, vec } from "../scval.js";

/**
 * The key the policy stores an order under: its `StorageKey::Order(account, rule id)`, a value
 * the contract encodes as a vector of the variant's name, the account and the rule id. Persistent
 * storage of the policy contract. A test compares it with the encoding the contract itself gives.
 */
export const orderStorageKey = (account: string, ruleId: number): xdr.ScVal =>
  vec([sym("Order"), new Address(account).toScVal(), u32(ruleId)]);

/** The ledger key of an order's entry, which needs rent like the contract's other entries. */
export const orderLedgerKey = (policy: string, account: string, ruleId: number): xdr.LedgerKey =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(policy).toScAddress(),
      key: orderStorageKey(account, ruleId),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
