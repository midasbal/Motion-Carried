import {
  Address,
  type Keypair,
  Operation,
  type rpc,
  scValToNative,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { describeRecipient } from "../accounts/payout.js";
import {
  freshAccount,
  inclusionFee,
  readContract,
  refuseUnlessAccepted,
  simulate,
  waitForTransaction,
} from "../chain.js";
import { assertSigningAllowed, type NetworkConfig } from "../network.js";
import { ArchivedEntryError } from "../rent/archived.js";
import { planRestore, runRestore } from "../rent/restore.js";
import { readEntries } from "../rent/ttl.js";
import { address, i128 } from "../scval.js";
import { keypairSigner } from "../signer.js";
import { prepareSorobanTransaction, sendSoroban } from "../soroban-send.js";
import { type OrderPayment, withRuleSignature } from "./authorize.js";
import { dateText, payeeWords } from "./describe.js";
import { OrderRefused, readHeldOrder } from "./read.js";
import type { OrderState } from "./terms.js";

/** Ledgers an order's authorization stays valid for: long enough to prepare and send, short enough to be of no use later. */
export const AUTHORIZATION_LEDGERS = 100;

export interface TriggerEnv {
  readonly server: rpc.Server;
  readonly network: NetworkConfig;
  /** The funded account that sends and pays the fee. It is not the treasury and signs nothing for it. */
  readonly payer: Keypair;
  /** The address reads are made from (any funded account, or the payer). */
  readonly source: string;
  /**
   * The existing check of a payment to its payee (a payee that cannot receive, a first payment to an
   * address the treasury has never paid): run before anything is sent. It returns the text to show
   * and whether it blocks the payment.
   */
  readonly preflight?: (
    payment: OrderPayment,
  ) => Promise<{ readonly text: string; readonly blocked: boolean }>;
  /** Restore archived entries the payment needs (default true); false stops with the restore command instead. */
  readonly restore?: boolean;
  /** Called with each thing done, so a command can print it as it happens. */
  readonly note?: (line: string) => void;
}

export interface TriggerResult {
  readonly hash: string;
  readonly ledger: number;
  readonly wrapped: boolean;
  readonly payment: OrderPayment;
  readonly paymentsLeftBefore: number;
  readonly paymentsLeftAfter: number;
  readonly nextDueAfter: bigint;
  readonly payeeBefore: bigint;
  readonly payeeAfter: bigint;
  readonly restored: number;
  readonly preflightText?: string;
}

/** The payment reached the chain but what it did to the balances is not what the order says. */
export class OrderReconciliationFailed extends OrderRefused {
  constructor(message: string) {
    super(message);
    this.name = "OrderReconciliationFailed";
  }
}

const balanceOf = async (env: TriggerEnv, token: string, holder: string): Promise<bigint> => {
  const v = await readContract(env.server, env.network, env.source, token, "balance", [
    address(holder),
  ]);
  const n = scValToNative(v) as unknown;
  if (typeof n !== "bigint") throw new Error("The token's balance was not a number");
  return n;
};

/** Restore the entries a payment needs, then say how many. */
async function restoreEntries(env: TriggerEnv, e: ArchivedEntryError): Promise<number> {
  const deps = e.entries.map((ref) => ({ ...ref, role: "storage" as const }));
  const read = await readEntries(env.server, env.network, deps);
  const plan = await planRestore(env.server, env.network, read.entries);
  if (plan.entries.length === 0) return 0;
  env.note?.(
    `Restoring ${plan.entries.length} archived entr${plan.entries.length === 1 ? "y" : "ies"} first (about ${plan.total} stroops).`,
  );
  const done = await runRestore(env.server, env.network, plan, env.payer);
  if (done.stillArchived.length > 0) {
    throw new OrderRefused(
      `${done.stillArchived.length} entr${done.stillArchived.length === 1 ? "y is" : "ies are"} still archived after the restore, so the payment cannot be sent.`,
    );
  }
  return plan.entries.length;
}

/** Why the order's next payment cannot be sent now, in a sentence, or undefined when it can. */
export function notSendableReason(
  order: OrderState,
  ruleId: number,
  name: string,
  closeTime: bigint,
): string | undefined {
  if (order.paymentsLeft === 0) {
    return `Rule ${ruleId} ("${name}") has made all ${order.payments} of its payments: there is nothing left to send.`;
  }
  if (closeTime < order.nextDue) {
    return `The next payment of rule ${ruleId} ("${name}") is not due until ${dateText(order.nextDue)}; the network's clock is at ${dateText(closeTime)}. The contract would refuse it.`;
  }
  return undefined;
}

/** What a payment that landed must have done, against what the balances and the order's counter say it did. */
export function reconciliationProblems(r: {
  readonly amount: bigint;
  /** The payee is the treasury itself, so its balance cannot move. */
  readonly payeeIsTreasury: boolean;
  readonly payeeBefore: bigint;
  readonly payeeAfter: bigint;
  readonly treasuryBefore: bigint;
  readonly treasuryAfter: bigint;
  readonly leftBefore: number;
  readonly leftAfter: number;
}): string[] {
  const problems: string[] = [];
  const paid = r.payeeAfter - r.payeeBefore;
  if (!r.payeeIsTreasury && paid !== r.amount) {
    problems.push(`the payee's balance changed by ${paid}, not by the order's ${r.amount}`);
  }
  const spent = r.treasuryBefore - r.treasuryAfter;
  if (!r.payeeIsTreasury && spent !== r.amount) {
    problems.push(`the treasury's balance fell by ${spent}, not by ${r.amount}`);
  }
  if (r.leftAfter !== r.leftBefore - 1) {
    problems.push(
      `the order's payments left went from ${r.leftBefore} to ${r.leftAfter}, not by one`,
    );
  }
  return problems;
}

/**
 * Send one payment of a standing order, as anyone may: a transaction from `payer` whose single
 * operation is the order's transfer, authorized by an entry that names the order's rule and
 * carries no signature. It is sent through the one sender. Before sending: the order must exist,
 * be on the pinned code, have payments left and be due; the payee is checked by the existing
 * payee check; archived entries are restored. After it lands: the payee's balance must have risen
 * by exactly the order's amount, the treasury's fallen by it, and the order's counters moved by one
 * payment, or the result is a failure and says what differs.
 */
export async function triggerOrder(
  env: TriggerEnv,
  account: string,
  ruleId: number,
): Promise<TriggerResult> {
  assertSigningAllowed(env.network);
  const held = await readHeldOrder(env.server, env.network, account, ruleId, env.source);
  const { order } = held;
  const latest = await env.server.getLatestLedger();
  const closeTime = BigInt(latest.closeTime);
  const notSendable = notSendableReason(order, ruleId, held.rule.name, closeTime);
  if (notSendable !== undefined) throw new OrderRefused(notSendable);
  const payment: OrderPayment = {
    account,
    token: order.token,
    payee: order.payee,
    amount: order.amount,
    ruleId,
  };
  let preflightText: string | undefined;
  if (env.preflight) {
    const pre = await env.preflight(payment);
    preflightText = pre.text;
    if (pre.blocked) {
      throw new OrderRefused(
        `The payee check stops this payment, and nothing was sent:\n${pre.text}`,
      );
    }
  }
  const payeeBase = describeRecipient(order.payee).base;
  const payeeBefore = await balanceOf(env, order.token, payeeBase);
  const treasuryBefore = await balanceOf(env, order.token, account);

  const func = xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({
      contractAddress: new Address(order.token).toScAddress(),
      functionName: "transfer",
      args: [address(account), address(order.payee), i128(order.amount)],
    }),
  );
  const build = async (auth: xdr.SorobanAuthorizationEntry[]) => {
    const source = await freshAccount(env.server, env.payer.publicKey());
    const op = Operation.invokeHostFunction({ func, auth });
    return new TransactionBuilder(source, {
      fee: (await inclusionFee(env.server)).toString(),
      networkPassphrase: env.network.passphrase,
    })
      .addOperation(op)
      .setTimeout(120)
      .build();
  };

  let restored = 0;
  const recordAndPrepare = async () => {
    const recording = await simulate(env.server, await build([]), {
      what: "This payment",
      target: account,
    });
    if ("error" in recording)
      throw new OrderRefused(
        `The network would not run this payment: ${recording.error.split("\n")[0]}`,
      );
    const recorded = recording.result?.auth ?? [];
    const mine = recorded.filter((a) => a.credentials.type !== "sorobanCredentialsSourceAccount");
    if (mine.length !== 1) {
      throw new OrderRefused(
        `The network asked for ${mine.length} authorizations for this payment; a standing order's payment needs exactly one.`,
      );
    }
    const expiry = (await env.server.getLatestLedger()).sequence + AUTHORIZATION_LEDGERS;
    const entry = withRuleSignature(mine[0] as xdr.SorobanAuthorizationEntry, payment, expiry);
    return prepareSorobanTransaction(env.server, await build([entry]));
  };
  let prepared: Awaited<ReturnType<typeof recordAndPrepare>>;
  try {
    prepared = await recordAndPrepare();
  } catch (e) {
    if (!(e instanceof ArchivedEntryError) || env.restore === false) throw e;
    restored = await restoreEntries(env, e);
    prepared = await recordAndPrepare();
  }

  const { sent, hash, wrapped } = await sendSoroban(
    env.server,
    keypairSigner(env.payer),
    prepared,
    env.network.passphrase,
  );
  refuseUnlessAccepted(sent);
  const outcome = await waitForTransaction(env.server, hash);
  if (outcome.status !== "SUCCESS") {
    throw new OrderRefused(
      `The payment transaction ${hash} failed on the network. Nothing was paid.`,
    );
  }
  const after = await readHeldOrder(env.server, env.network, account, ruleId, env.source);
  const payeeAfter = await balanceOf(env, order.token, payeeBase);
  const treasuryAfter = await balanceOf(env, order.token, account);
  const problems = reconciliationProblems({
    amount: order.amount,
    payeeIsTreasury: payeeBase === account,
    payeeBefore,
    payeeAfter,
    treasuryBefore,
    treasuryAfter,
    leftBefore: order.paymentsLeft,
    leftAfter: after.order.paymentsLeft,
  });
  if (problems.length > 0) {
    throw new OrderReconciliationFailed(
      `Transaction ${hash} landed, but it did not do what the order says: ${problems.join("; ")}. Other payments to the same payee in the same ledgers can explain a balance difference; check the transaction before relying on this payment.`,
    );
  }
  return {
    hash,
    ledger: outcome.ledger,
    wrapped,
    payment,
    paymentsLeftBefore: order.paymentsLeft,
    paymentsLeftAfter: after.order.paymentsLeft,
    nextDueAfter: after.order.nextDue,
    payeeBefore,
    payeeAfter,
    restored,
    ...(preflightText === undefined ? {} : { preflightText }),
  };
}

/** One line for a payment that was sent. */
export const triggerLine = (r: TriggerResult, amount: (n: bigint) => string): string =>
  `Sent ${amount(r.payment.amount)} to ${payeeWords(r.payment.payee)} for rule ${r.payment.ruleId}: transaction ${r.hash} in ledger ${r.ledger}. The payee's balance rose from ${amount(r.payeeBefore)} to ${amount(r.payeeAfter)}; ${r.paymentsLeftAfter} payment${r.paymentsLeftAfter === 1 ? "" : "s"} left${r.paymentsLeftAfter === 0 ? "" : `, the next from ${dateText(r.nextDueAfter)}`}.`;
