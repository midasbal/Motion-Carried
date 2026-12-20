import { StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { sha256 } from "../accounts/digest.js";
import type { NetworkConfig } from "../network.js";
import type { JsonGet, JsonRpc } from "./read.js";
import { NotFound } from "./read.js";

/** What reading a creation transaction from the chain showed. */
export type CreationCheck =
  | { readonly ok: true; readonly ledger: number }
  | {
      readonly ok: false;
      readonly message: string;
      /** The network does not show the transaction (too old, or never there): nothing is refuted, nothing is shown. */
      readonly notShown?: true;
    };

const BAD = (message: string): CreationCheck => ({ ok: false, message });
const NOT_SHOWN = (message: string): CreationCheck => ({ ok: false, message, notShown: true });

/** What reading a creation transaction needs of a network: its passphrase. */
interface CreationEnv {
  readonly network: Pick<NetworkConfig, "passphrase">;
  readonly horizon: JsonGet;
  readonly rpc?: JsonRpc;
}

/**
 * Check that a transaction is the one that created this treasury, reading everything from the
 * chain: for a smart account, a successful transaction whose single operation deploys a contract
 * and whose contract id (derived from the operation, not taken from anyone's word) is the
 * treasury; for a classic account, a successful transaction with a create-account operation for
 * it. The ledger it closed in is the opening the books are built on. A smart transaction is read
 * from the RPC, which keeps about seven days; an older creation cannot be shown, and the books
 * then ask for a stated checkpoint instead.
 */
export async function verifyCreation(
  env: CreationEnv,
  kind: "smart" | "classic",
  treasury: string,
  txHash: string,
): Promise<CreationCheck> {
  if (!/^[0-9a-f]{64}$/.test(txHash))
    return BAD("A transaction hash is 64 hexadecimal characters.");
  return kind === "smart"
    ? verifySmart(env, treasury, txHash)
    : verifyClassic(env.horizon, treasury, txHash);
}

async function verifySmart(
  env: Pick<CreationEnv, "network" | "rpc">,
  treasury: string,
  txHash: string,
): Promise<CreationCheck> {
  if (!env.rpc) return BAD("This pool has no Soroban RPC to read the creation transaction from.");
  const res = await env.rpc.call<{ status: string; ledger?: number; envelopeXdr?: string }>(
    "getTransaction",
    { hash: txHash },
  );
  if (res.status === "NOT_FOUND") {
    return NOT_SHOWN(
      "The network does not show this transaction. A Soroban RPC keeps about seven days, so the creation of an older treasury cannot be shown this way: state its balances at a ledger (a checkpoint) instead.",
    );
  }
  if (res.status !== "SUCCESS" || !res.envelopeXdr || typeof res.ledger !== "number") {
    return BAD("That transaction did not succeed, so it did not create anything.");
  }
  const tx = TransactionBuilder.fromXDR(res.envelopeXdr, env.network.passphrase);
  const inner = "innerTransaction" in tx ? tx.innerTransaction : tx;
  const op = inner.operations[0];
  if (inner.operations.length !== 1 || op?.type !== "invokeHostFunction") {
    return BAD("That transaction is not a single contract deployment.");
  }
  const fn = op.func;
  let preimage: xdr.ContractIdPreimage;
  if (fn.type === "hostFunctionTypeCreateContractV2") {
    preimage = fn.createContractV2.contractIdPreimage;
  } else if (fn.type === "hostFunctionTypeCreateContract") {
    preimage = fn.createContract.contractIdPreimage;
  } else {
    return BAD("That transaction does not deploy a contract.");
  }
  const id = StrKey.encodeContract(
    sha256(
      xdr.HashIdPreimage.envelopeTypeContractId(
        new xdr.HashIdPreimageContractId({
          networkId: sha256(new TextEncoder().encode(env.network.passphrase)),
          contractIdPreimage: preimage,
        }),
      ).toXDR(),
    ),
  );
  if (id !== treasury) return BAD("That transaction deployed a different contract.");
  return { ok: true, ledger: res.ledger };
}

async function verifyClassic(
  horizon: JsonGet,
  treasury: string,
  txHash: string,
): Promise<CreationCheck> {
  let tx: { successful?: boolean; ledger?: number };
  let ops: { _embedded?: { records?: { type?: string; account?: string }[] } };
  try {
    tx = await horizon.get(`/transactions/${txHash}`);
    ops = await horizon.get(`/transactions/${txHash}/operations?limit=200`);
  } catch (e) {
    if (e instanceof NotFound) return NOT_SHOWN("The network does not show this transaction.");
    throw e;
  }
  if (tx.successful !== true || typeof tx.ledger !== "number") {
    return BAD("That transaction did not succeed, so it did not create anything.");
  }
  const made = (ops._embedded?.records ?? []).some(
    (o) => o.type === "create_account" && o.account === treasury,
  );
  return made
    ? { ok: true, ledger: tx.ledger }
    : BAD("That transaction did not create this account.");
}
