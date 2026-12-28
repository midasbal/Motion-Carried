import { Address, type rpc, xdr } from "@stellar/stellar-sdk";

/**
 * The ledger entry that records a consumed authorization nonce. An address-credential
 * entry that a contract actually used (by calling require_auth for that address) leaves
 * this entry behind; an entry that only rides along in a transaction does not.
 */
export function nonceLedgerKey(addressString: string, nonce: bigint | string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(addressString).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyNonce(
        new xdr.ScNonceKey({ nonce: xdr.Int64.fromString(nonce.toString()) }),
      ),
      durability: xdr.ContractDataDurability.temporary,
    }),
  );
}

/**
 * True when the nonce of an authorization entry has been consumed on chain. Nonce
 * entries live in temporary storage until the entry's signature expiry, so after
 * that ledger this cannot tell consumed from never used; callers use it only for
 * entries that have not yet expired.
 */
export async function nonceConsumed(
  server: rpc.Server,
  addressString: string,
  nonce: bigint | string,
): Promise<boolean> {
  const res = await server.getLedgerEntries(nonceLedgerKey(addressString, nonce));
  return res.entries.length > 0;
}

/** The most keys one `getLedgerEntries` is asked for: the node's own limit. */
export const LEDGER_ENTRIES_PER_READ = 200;

/**
 * Which of several authorization nonces have been consumed, read with as few calls as the node's
 * limit allows (one for up to 200) instead of one call each. The answer is in the order asked.
 */
export async function nonceConsumedMany(
  server: rpc.Server,
  asked: readonly { readonly address: string; readonly nonce: bigint | string }[],
): Promise<boolean[]> {
  const keys = asked.map((a) => nonceLedgerKey(a.address, a.nonce));
  const found = new Set<string>();
  for (let i = 0; i < keys.length; i += LEDGER_ENTRIES_PER_READ) {
    const res = await server.getLedgerEntries(...keys.slice(i, i + LEDGER_ENTRIES_PER_READ));
    for (const e of res.entries) found.add(e.key.toXDR("base64"));
  }
  return keys.map((k) => found.has(k.toXDR("base64")));
}

/** An authorization nonce that a transaction created on chain, which is how the host records using an entry. */
export interface ConsumedNonce {
  readonly address: string;
  readonly nonce: string;
}

/**
 * The nonces that one transaction consumed, read from its own result metadata. This is tied to the
 * transaction itself (not to the current state of the ledger), so it still answers after the
 * temporary nonce entry has expired. Returns undefined when the metadata is in a form this code
 * does not read, so the caller fails closed instead of guessing.
 */
export function consumedNonces(meta: xdr.TransactionMeta): ConsumedNonce[] | undefined {
  let operations: readonly { readonly changes: readonly xdr.LedgerEntryChange[] }[];
  if (meta.type === "v4") operations = meta.v4.operations;
  else if (meta.type === "v3") operations = meta.v3.operations;
  else return undefined;
  const out: ConsumedNonce[] = [];
  for (const op of operations) {
    for (const change of op.changes) {
      if (change.type !== "ledgerEntryCreated") continue;
      const data = change.created.data;
      if (data.type !== "contractData") continue;
      const key = data.contractData.key;
      if (key.type !== "scvLedgerKeyNonce") continue;
      out.push({
        address: Address.fromScAddress(data.contractData.contract).toString(),
        nonce: key.nonceKey.nonce.toString(),
      });
    }
  }
  return out;
}
