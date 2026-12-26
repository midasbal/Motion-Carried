import {
  exactDurationText,
  formatUnits,
  fundFromFriendbot,
  notSendableReason,
  OrderRefused,
  type OrderRow,
  type OrderStatus,
  orderPreflight,
  orderUnits,
  plain,
  type RuleView,
  readHeldOrder,
  readOrderListing,
  STATUS_WORDS,
  TESTNET_READ_SOURCE,
  triggerLine,
  triggerOrder,
} from "@motion-carried/core";
import { Keypair } from "@stellar/stellar-sdk";
import type { AppEnv } from "./env.js";
import { explorerTx } from "./links.js";
import { payoutEnvOf } from "./propose.js";
import { signingRefusal } from "./signing.js";
import { failureLines } from "./text.js";
import type { TreasuryReads } from "./treasury-read.js";

export interface OrderPageRow {
  readonly rule: number;
  readonly name: string;
  readonly status: OrderStatus;
  /** The status in the words `carried order list` uses. */
  readonly statusText: string;
  readonly payee: string;
  readonly amount: string;
  /** Every period, in words. */
  readonly every: string;
  readonly paymentsLeft: number;
  readonly payments: number;
  /** UTC, empty once finished. */
  readonly nextDue: string;
  /** Seconds after the chain's clock reading that this order becomes due; undefined when finished or already due. */
  readonly dueIn?: number;
  /** The plain sentence of the decode: who may send what, to whom, how often, and from when. */
  readonly sentence: string;
}

export interface OrdersSection {
  readonly rows: readonly OrderPageRow[];
  /** When the chain's clock was read, on this page's own steady clock (milliseconds), so the time since can be told. */
  readonly readAt: number;
  /** Said when the treasury has none. */
  readonly empty?: string;
  /** Why no payment can be sent from this page (the main network), or undefined on the test network. */
  readonly sendRefusal?: string;
}

/** The orders of a smart treasury, read by the same core function as `carried order list`. */
export async function loadOrders(
  app: AppEnv,
  treasury: string,
  reads?: TreasuryReads,
): Promise<OrdersSection> {
  const server = app.readers.rpc;
  if (server === undefined) throw new Error("This app has no Soroban RPC configured.");
  // The rules the page's own read has made (or is making) and the chain's clock, asked together;
  // without a shared read the listing reads both itself.
  let known: { rules: readonly RuleView[]; closeTime: number } | undefined;
  if (reads) {
    try {
      const [rules, latest] = await Promise.all([reads.rules(), server.getLatestLedger()]);
      const closeTime = Number(latest.closeTime);
      if (Number.isSafeInteger(closeTime) && closeTime > 0) known = { rules, closeTime };
    } catch {
      known = undefined;
    }
  }
  const listing = await readOrderListing(server, app.network, treasury, TESTNET_READ_SOURCE, known);
  const readAt = performance.now();
  const rows = listing.rows.map(
    (r: OrderRow): OrderPageRow => ({
      rule: r.rule,
      name: plain(r.name),
      status: r.status,
      statusText: STATUS_WORDS[r.status],
      payee: r.order.payee,
      amount: r.amountText,
      every: exactDurationText(r.order.periodSeconds),
      paymentsLeft: r.order.paymentsLeft,
      payments: r.order.payments,
      nextDue: r.nextDueText,
      ...(r.dueIn === undefined ? {} : { dueIn: r.dueIn }),
      sentence: plain(r.text),
    }),
  );
  const refused = signingRefusal(app);
  return {
    rows,
    readAt,
    ...(rows.length === 0 ? { empty: "This treasury has no standing orders." } : {}),
    ...(refused ? { sendRefusal: refused } : {}),
  };
}

export interface SentPayment {
  /** One plain sentence: what was paid, to whom, and what is left. */
  readonly sentence: string;
  /** The payee check's own text. */
  readonly payeeCheck: string;
  readonly hash: string;
  readonly explorer: string;
}

export type SendResult =
  | { readonly kind: "sent"; readonly sent: SentPayment }
  | { readonly kind: "refused"; readonly text: string };

/**
 * Send the next payment of an order, as anyone may. Before the faucet is asked for anything the
 * order is read again and a payment that cannot be sent now (not due, finished, cancelled) is
 * answered with core's own sentence. Otherwise a key is made here, in memory, funded from the test
 * network's faucet, never saved and never a signer, and core's `triggerOrder` does the rest: the
 * payee check, the one sender, and the reconciliation of the balances.
 */
export async function sendOrderPayment(
  app: AppEnv,
  treasury: string,
  rule: number,
  note: (line: string) => void,
): Promise<SendResult> {
  const refused = signingRefusal(app);
  if (refused) return { kind: "refused", text: refused };
  const server = app.readers.rpc;
  if (server === undefined)
    return { kind: "refused", text: "This app has no Soroban RPC configured." };
  try {
    const held = await readHeldOrder(server, app.network, treasury, rule, TESTNET_READ_SOURCE);
    const closeTime = BigInt((await server.getLatestLedger()).closeTime);
    const reason = notSendableReason(held.order, rule, held.rule.name, closeTime);
    if (reason !== undefined) return { kind: "refused", text: plain(reason) };
    const units = (await orderUnits(server, app.network, TESTNET_READ_SOURCE, [held.order.token]))[
      held.order.token
    ];
    const payer = Keypair.random();
    note("Asking the test network's faucet to fund a key made for this one payment.");
    await fundFromFriendbot(app.network, payer.publicKey());
    const result = await triggerOrder(
      {
        server,
        network: app.network,
        payer,
        source: TESTNET_READ_SOURCE,
        note,
        preflight: orderPreflight(payoutEnvOf(app), () => units?.decimals ?? 7),
      },
      treasury,
      rule,
    );
    const sentence = plain(
      triggerLine(result, (n) => formatUnits(n, units ?? {})),
      { keep: " " },
    );
    return {
      kind: "sent",
      sent: {
        sentence,
        payeeCheck: plain(result.preflightText ?? "", { keep: "\n " }),
        hash: result.hash,
        explorer: explorerTx(app.network.name, result.hash),
      },
    };
  } catch (e) {
    // The order's own sentences (not due, finished, a payee check that stops it, a reconciliation
    // that differs) are shown as they are; anything else goes through the plain failure text.
    return {
      kind: "refused",
      text: e instanceof OrderRefused ? plain(e.message, { keep: "\n " }) : failureLines(e),
    };
  }
}
