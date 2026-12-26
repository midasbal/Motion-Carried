import type { rpc } from "@stellar/stellar-sdk";
import { formatUnits, type UnitFormat } from "../accounts/headroom.js";
import { type RuleView, readAccountRules } from "../accounts/rules.js";
import { TESTNET_POLICIES } from "../accounts/template.js";
import type { NetworkConfig } from "../network.js";
import { readTokenUnits } from "../payout/facts.js";
import { TESTNET_CONTRACTS } from "../testnet-contracts.js";
import { dateText, ordersOf, stateText } from "./describe.js";
import { dueInSeconds, type OrderStatus, statusOf } from "./read.js";
import type { OrderState } from "./terms.js";

/** How each status is said where a person reads it. */
export const STATUS_WORDS: Readonly<Record<OrderStatus, string>> = {
  waiting: "waiting",
  due: "DUE: anyone may send it now",
  overdue: "OVERDUE: due and not sent",
  finished: "finished",
};

/** One standing order of a treasury, as `carried order list` and the treasury page show it. */
export interface OrderRow {
  readonly rule: number;
  readonly name: string;
  readonly status: OrderStatus;
  /** The plain sentence: who may send what, to whom, how often, how many are left, and from when. */
  readonly text: string;
  readonly order: OrderState;
  /** One payment in the token's own units, for example "1 XLM". */
  readonly amountText: string;
  /** When the next payment is due, in UTC; empty once finished. */
  readonly nextDueText: string;
  /** The ledger the order's rule ends at, when it has an end. */
  readonly ends: number | null;
  /** Seconds after `closeTime` that the order becomes due; undefined when finished or already due. */
  readonly dueIn?: number;
}

export interface OrderListing {
  readonly treasury: string;
  /** The network's clock when the list was read, in seconds. */
  readonly closeTime: number;
  readonly rows: readonly OrderRow[];
}

/** The units of the tokens orders pay: the network's own asset, and each token read from the chain (base units when a token's are not read). */
export async function orderUnits(
  server: rpc.Server,
  network: NetworkConfig,
  source: string,
  tokens: readonly string[],
): Promise<Record<string, UnitFormat>> {
  const units: Record<string, UnitFormat> = {
    [TESTNET_CONTRACTS.nativeAsset]: { symbol: "XLM", decimals: 7 },
  };
  const rest = tokens.filter((t) => units[t] === undefined);
  if (rest.length > 0) {
    try {
      Object.assign(units, (await readTokenUnits(server, network, source, rest)).units);
    } catch {
      // amounts of a token whose units were not read are shown in base units
    }
  }
  return units;
}

/**
 * Every standing order of the pinned policy on a treasury, read from the chain: each rule, what the
 * policy itself reports for it, and where it stands against the network's clock. Nothing is sent.
 */
export async function readOrderListing(
  server: rpc.Server,
  network: NetworkConfig,
  treasury: string,
  source: string,
  /** The rules and the network's clock, when the caller has just read them: they are not read again. */
  known?: { readonly rules: readonly RuleView[]; readonly closeTime?: number },
): Promise<OrderListing> {
  const rules =
    known?.rules ?? (await readAccountRules(server, network, TESTNET_POLICIES, treasury, source));
  const closeTime = known?.closeTime ?? Number((await server.getLatestLedger()).closeTime);
  const orders = ordersOf(rules);
  const units = await orderUnits(
    server,
    network,
    source,
    orders.map((x) => x.order.token),
  );
  const rows = orders.map(({ rule, order }): OrderRow => {
    const unit = units[order.token] ?? {};
    const amount = (n: bigint): string => formatUnits(n, unit);
    return {
      rule: rule.id,
      name: rule.name,
      status: statusOf(order, closeTime),
      text: stateText(order, amount),
      order,
      amountText: amount(order.amount),
      nextDueText: order.paymentsLeft === 0 ? "" : dateText(order.nextDue),
      ends: rule.validUntil,
      ...(dueInSeconds(order, closeTime) === undefined
        ? {}
        : { dueIn: dueInSeconds(order, closeTime) as number }),
    };
  });
  return { treasury, closeTime, rows };
}
