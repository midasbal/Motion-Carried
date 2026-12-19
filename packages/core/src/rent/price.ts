import {
  type Keypair,
  Operation,
  type rpc,
  SorobanDataBuilder,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import {
  freshAccount,
  refuseUnlessAccepted,
  type TxOutcome,
  waitForTransaction,
} from "../chain.js";
import { assertSigningAllowed, type NetworkConfig } from "../network.js";
import { simulationAccount } from "./ttl.js";
import { BASE_FEE_STROOPS } from "./types.js";

/** Which operation a transaction carries. */
export type RentOperation =
  { readonly kind: "extend"; readonly extendTo: number } | { readonly kind: "restore" };

/** One transaction of a plan, priced by its simulation. */
export interface PricedTx {
  readonly operation: RentOperation;
  /** The entries it covers, ledger keys as XDR base64. */
  readonly keys: readonly string[];
  /** The simulation's resource fee, stroops. */
  readonly resourceFee: bigint;
  /** The base fee of the one operation, stroops. */
  readonly baseFee: bigint;
  /** What it costs: the resource fee and the base fee. */
  readonly total: bigint;
  /** The resources and footprint the simulation asked for (SorobanTransactionData, XDR base64). */
  readonly data: string;
}

const operationOf = (o: RentOperation): xdr.Operation =>
  o.kind === "extend"
    ? Operation.extendFootprintTtl({ extendTo: o.extendTo })
    : Operation.restoreFootprint({});

const footprintFor = (o: RentOperation, keys: readonly xdr.LedgerKey[]): SorobanDataBuilder =>
  o.kind === "extend"
    ? new SorobanDataBuilder().setFootprint([...keys], [])
    : new SorobanDataBuilder().setFootprint([], [...keys]);

/** Simulate one transaction that extends or restores the keys, and price it. Throws with the network's reason when it is refused. */
export async function priceTransaction(
  server: rpc.Server,
  network: NetworkConfig,
  operation: RentOperation,
  keys: readonly xdr.LedgerKey[],
): Promise<PricedTx> {
  const tx = new TransactionBuilder(simulationAccount(), {
    fee: "100",
    networkPassphrase: network.passphrase,
  })
    .addOperation(operationOf(operation))
    .setSorobanData(footprintFor(operation, keys).build())
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if ("error" in sim) throw new Error(sim.error.split("\n")[0] ?? "the simulation failed");
  const data = (sim as { transactionData?: SorobanDataBuilder }).transactionData;
  if (!data) throw new Error("the simulation returned no resources");
  const resourceFee = BigInt(sim.minResourceFee);
  return {
    operation,
    keys: keys.map((k) => k.toXDR("base64")),
    resourceFee,
    baseFee: BASE_FEE_STROOPS,
    total: resourceFee + BASE_FEE_STROOPS,
    data: data.build().toXDR("base64"),
  };
}

/**
 * Pack the keys into as few transactions as the network's limits allow. All of them go in one
 * simulation first; one the network refuses (too many entries, too many bytes) is split in halves
 * and each half tried, down to a single entry, whose refusal is raised. No limit is assumed.
 */
export async function packTransactions(
  server: rpc.Server,
  network: NetworkConfig,
  operation: RentOperation,
  keys: readonly xdr.LedgerKey[],
): Promise<PricedTx[]> {
  if (keys.length === 0) return [];
  const sorted = [...keys].sort((a, b) => a.toXDR("base64").localeCompare(b.toXDR("base64")));
  const go = async (part: readonly xdr.LedgerKey[]): Promise<PricedTx[]> => {
    try {
      return [await priceTransaction(server, network, operation, part)];
    } catch (e) {
      if (part.length === 1) throw e;
      const half = Math.ceil(part.length / 2);
      return [...(await go(part.slice(0, half))), ...(await go(part.slice(half)))];
    }
  };
  return go(sorted);
}

/** Extra room on the resource fee when sending: the price can move by a ledger or two between simulation and inclusion. */
export const RENT_FEE_MARGIN_PERCENT = 20;
/** What is bid for inclusion; the network charges its base fee and returns the rest. */
const INCLUSION_BID_STROOPS = 100_000n;

/** What a sent rent transaction cost and where it landed. */
export interface SentRentTx {
  readonly outcome: TxOutcome;
  /** The fee the network charged, stroops, when it could be read. */
  readonly feeCharged?: bigint;
}

/** Sign and send one priced transaction (testnet only) and wait for the answer. */
export async function sendPriced(
  server: rpc.Server,
  network: NetworkConfig,
  payer: Keypair,
  priced: PricedTx,
): Promise<SentRentTx> {
  assertSigningAllowed(network);
  const resource = (priced.resourceFee * BigInt(100 + RENT_FEE_MARGIN_PERCENT) + 99n) / 100n;
  const data = new SorobanDataBuilder(priced.data).setResourceFee(resource).build();
  const tx = new TransactionBuilder(await freshAccount(server, payer.publicKey()), {
    fee: (resource + INCLUSION_BID_STROOPS).toString(),
    networkPassphrase: network.passphrase,
  })
    .addOperation(operationOf(priced.operation))
    .setSorobanData(data)
    .setTimeout(120)
    .build();
  tx.sign(payer);
  const sent = await server.sendTransaction(tx);
  refuseUnlessAccepted(sent);
  const outcome = await waitForTransaction(server, sent.hash);
  const charged = (outcome.raw as { resultXdr?: { feeCharged?: bigint | number | string } })
    .resultXdr?.feeCharged;
  return { outcome, ...(charged === undefined ? {} : { feeCharged: BigInt(charged) }) };
}
