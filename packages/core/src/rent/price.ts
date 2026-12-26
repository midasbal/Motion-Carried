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
  inclusionFee,
  refuseUnlessAccepted,
  TRANSACTION_WAIT_SECONDS,
  TransactionUnknown,
  type TxOutcome,
  waitForTransaction,
} from "../chain.js";
import { assertSigningAllowed, type NetworkConfig } from "../network.js";
import type { SendPacing } from "../send.js";
import { keypairSigner } from "../signer.js";
import { buildSorobanTransaction, sendSoroban } from "../soroban-send.js";
import { packByLimits, readTransactionLimits, type TransactionLimits } from "./limits.js";
import { firstLine, simulationAccount } from "./ttl.js";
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

/** The simulation said no to these entries (too many, too large, or not reachable). The reason is the network's. */
export class PriceRefused extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "PriceRefused";
  }
}

/**
 * The footprint the simulation answers with must hold only entries the plan names, in the part the
 * operation uses. The node leaves out an entry that needs nothing (one that already lives long
 * enough, one that is not archived), so it may hold fewer; one it was not asked about, or one in
 * the other part, would have the payer sign an extension or a restore of something the plan never showed.
 */
function assertFootprintWithin(
  operation: RentOperation,
  keys: readonly xdr.LedgerKey[],
  data: SorobanDataBuilder,
): void {
  const [used, other] =
    operation.kind === "extend"
      ? [data.getReadOnly(), data.getReadWrite()]
      : [data.getReadWrite(), data.getReadOnly()];
  const named = new Set(keys.map((k) => k.toXDR("base64")));
  if (other.length > 0 || used.some((k) => !named.has(k.toXDR("base64")))) {
    throw new Error(
      "The RPC answered with other entries than the plan names, so nothing is signed. Use an RPC you trust (--rpc).",
    );
  }
}

/** Simulate one transaction that extends or restores the keys, and price it. Throws PriceRefused with the network's reason when it is refused. */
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
  if ("error" in sim) throw new PriceRefused(firstLine(sim.error));
  const data = (sim as { transactionData?: SorobanDataBuilder }).transactionData;
  if (!data) throw new Error("the simulation returned no resources");
  assertFootprintWithin(operation, keys, data);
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
 * Pack the keys into as few transactions as the network's limits allow. The keys are first cut at
 * the limits read from the network's configuration (`packByLimits`), and each part is simulated;
 * one the network still refuses (too many bytes read or written) is split in halves and each half
 * tried, down to a single entry, whose refusal is raised. The fee is not a limit: a part that costs
 * more than a plain transaction can declare is sent in a fee-bump. When the limits cannot be read,
 * the simulation's refusals alone decide. Only a refusal splits: a failure to reach the node, or an
 * answer that does not match the plan, stops at once.
 */
export async function packTransactions(
  server: rpc.Server,
  network: NetworkConfig,
  operation: RentOperation,
  keys: readonly xdr.LedgerKey[],
  limits?: TransactionLimits,
): Promise<PricedTx[]> {
  if (keys.length === 0) return [];
  const unique = new Map(keys.map((k) => [k.toXDR("base64"), k] as const));
  const sorted = [...unique.values()].sort((a, b) =>
    a.toXDR("base64").localeCompare(b.toXDR("base64")),
  );
  const known = limits ?? (await readTransactionLimits(server).catch(() => undefined));
  const go = async (part: readonly xdr.LedgerKey[]): Promise<PricedTx[]> => {
    try {
      return [await priceTransaction(server, network, operation, part)];
    } catch (e) {
      if (part.length === 1 || !(e instanceof PriceRefused)) throw e;
      const half = Math.ceil(part.length / 2);
      return [...(await go(part.slice(0, half))), ...(await go(part.slice(half)))];
    }
  };
  const parts = known ? packByLimits(operation, sorted, known) : [sorted];
  const priced: PricedTx[] = [];
  for (const part of parts) priced.push(...(await go(part)));
  return priced;
}

/** Extra room on the resource fee when sending: the price can move by a ledger or two between simulation and inclusion. */
export const RENT_FEE_MARGIN_PERCENT = 20;

/** The resource fee a sent transaction declares: the simulated one with the margin on top. */
const declaredResourceFee = (priced: PricedTx): bigint =>
  (priced.resourceFee * BigInt(100 + RENT_FEE_MARGIN_PERCENT) + 99n) / 100n;

/**
 * The most the payer can be charged for the transactions at once: the fee each one bids (the
 * resource fee with its margin, plus the inclusion bid). The network checks the payer's balance
 * against the bid, not the price, so this is what must be on hand. What is not used is refunded.
 */
export async function maxFeeOf(server: rpc.Server, txs: readonly PricedTx[]): Promise<bigint> {
  const inclusion = await inclusionFee(server);
  return txs.reduce((sum, t) => sum + declaredResourceFee(t) + inclusion, 0n);
}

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
  pacing?: SendPacing,
): Promise<SentRentTx> {
  assertSigningAllowed(network);
  const resource = declaredResourceFee(priced);
  const data = new SorobanDataBuilder(priced.data).setResourceFee(resource).build();
  const tx = buildSorobanTransaction({
    account: await freshAccount(server, payer.publicKey()),
    passphrase: network.passphrase,
    operation: operationOf(priced.operation),
    data,
    inclusionFee: await inclusionFee(server),
    timeoutSeconds: TRANSACTION_WAIT_SECONDS,
  });
  const { sent, hash } = await sendSoroban(server, keypairSigner(payer), tx, network.passphrase, {
    ...(pacing === undefined ? {} : { pacing }),
  });
  refuseUnlessAccepted(sent);
  const outcome = await waitForTransaction(server, hash);
  const charged = (outcome.raw as { resultXdr?: { feeCharged?: bigint | number | string } })
    .resultXdr?.feeCharged;
  return { outcome, ...(charged === undefined ? {} : { feeCharged: BigInt(charged) }) };
}

/** A run of several transactions that stopped part of the way: what landed, and that running it again is safe. */
export class RentStopped extends Error {
  /** The transactions that landed before it stopped. */
  readonly hashes: readonly string[];
  /** The transaction whose result is not known, when that is why it stopped. */
  readonly unknown?: string;
  /** How many transactions the run had. */
  readonly total: number;
  /** Why it stopped, in the words of the failure. */
  readonly why: string;
  readonly what: "extension" | "restore";
  constructor(
    what: "extension" | "restore",
    hashes: readonly string[],
    total: number,
    reason: unknown,
  ) {
    const why = reason instanceof Error ? reason.message : String(reason);
    super(
      `The ${what} stopped after ${hashes.length} of ${total} transactions landed${hashes.length > 0 ? ` (${hashes.join(", ")})` : ""}. ${why} Run the same command again: it reads the entries again and sends only what is still needed.`,
      { cause: reason },
    );
    this.name = "RentStopped";
    this.hashes = hashes;
    this.total = total;
    this.why = why;
    this.what = what;
    if (reason instanceof TransactionUnknown) this.unknown = reason.hash;
  }
}

/** The transactions of a plan, sent in order. */
export interface PlanRun {
  readonly hashes: readonly string[];
  readonly feeCharged: bigint;
  /** The ledger each entry's transaction landed in (key to ledger). */
  readonly landedAt: ReadonlyMap<string, number>;
}

/**
 * Send a plan's transactions one after the other. A transaction that fails, is refused or has no
 * result in time stops the run with `RentStopped`, which names what already landed.
 */
export async function sendPlan(
  server: rpc.Server,
  network: NetworkConfig,
  payer: Keypair,
  txs: readonly PricedTx[],
  what: "extension" | "restore",
  onSent?: (sent: SentRentTx, index: number) => void,
): Promise<PlanRun> {
  const hashes: string[] = [];
  const landedAt = new Map<string, number>();
  let fee = 0n;
  for (const [i, tx] of txs.entries()) {
    let sent: SentRentTx;
    try {
      sent = await sendPriced(server, network, payer, tx);
    } catch (e) {
      throw new RentStopped(what, hashes, txs.length, e);
    }
    if (sent.outcome.status !== "SUCCESS") {
      throw new RentStopped(
        what,
        hashes,
        txs.length,
        `The ${what} failed on the network (${sent.outcome.hash}).`,
      );
    }
    hashes.push(sent.outcome.hash);
    fee += sent.feeCharged ?? 0n;
    for (const k of tx.keys) landedAt.set(k, sent.outcome.ledger);
    onSent?.(sent, i);
  }
  return { hashes, feeCharged: fee, landedAt };
}
