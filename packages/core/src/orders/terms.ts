import { Address, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { describeRecipient } from "../accounts/payout.js";
import { address, i128, scStruct, u32, u64 } from "../scval.js";

/**
 * What a standing order is, as the policy contract installs it. Times are seconds of ledger close
 * time (not ledgers), amounts are the token's base units. The payee is a G, C or M address; an M
 * address carries a memo id that is matched exactly.
 */
export interface OrderTerms {
  readonly payee: string;
  readonly amount: bigint;
  readonly periodSeconds: bigint;
  readonly payments: number;
  /** The close time from which the first payment may be sent. */
  readonly firstDue: bigint;
}

/** An order as the policy reports it (`get_order`): the token, what it pays, and where it stands. */
export interface OrderState {
  readonly token: string;
  readonly payee: string;
  readonly amount: bigint;
  readonly periodSeconds: bigint;
  /** How many payments the order was created with. */
  readonly payments: number;
  readonly paymentsLeft: number;
  /** The close time from which the next payment may be sent. */
  readonly nextDue: bigint;
}

const U64_MAX = (1n << 64n) - 1n;
const I128_MAX = (1n << 127n) - 1n;

/** The install parameters the account hands to the policy: a struct with the five fields, keys in host order. */
export function orderParamsScVal(t: OrderTerms): xdr.ScVal {
  return scStruct({
    payee: address(t.payee),
    amount: i128(t.amount),
    period_seconds: u64(t.periodSeconds),
    payments: u32(t.payments),
    first_due: u64(t.firstDue),
  });
}

const FIELDS = ["amount", "first_due", "payee", "payments", "period_seconds"] as const;

/**
 * Read install parameters strictly: exactly the five fields, each of the type the contract
 * declares. Anything else is not an order of this policy and returns undefined (the decode then
 * treats the policy as one it does not know).
 */
export function readOrderParams(v: xdr.ScVal | undefined): OrderTerms | undefined {
  if (v?.type !== "scvMap" || !v.map || v.map.length !== FIELDS.length) return undefined;
  const f = new Map<string, xdr.ScVal>();
  for (const e of v.map) {
    if (e.key.type !== "scvSymbol") return undefined;
    f.set(e.key.value.toString(), e.val);
  }
  if (!FIELDS.every((k) => f.has(k))) return undefined;
  const need = (k: (typeof FIELDS)[number]): xdr.ScVal => f.get(k) as xdr.ScVal;
  try {
    const payee = need("payee");
    const amount = need("amount");
    const period = need("period_seconds");
    const payments = need("payments");
    const first = need("first_due");
    if (
      payee.type !== "scvAddress" ||
      amount.type !== "scvI128" ||
      period.type !== "scvU64" ||
      payments.type !== "scvU32" ||
      first.type !== "scvU64"
    ) {
      return undefined;
    }
    return {
      payee: Address.fromScVal(payee).toString(),
      amount: BigInt(scValToNative(amount) as bigint),
      periodSeconds: BigInt(scValToNative(period) as bigint),
      payments: Number(scValToNative(payments)),
      firstDue: BigInt(scValToNative(first) as bigint),
    };
  } catch {
    return undefined;
  }
}

/** Read the policy's `get_order` answer. Throws when it is not an order. */
export function readOrderState(v: xdr.ScVal): OrderState {
  if (v.type !== "scvMap") throw new Error("The standing order is not a struct");
  const n = scValToNative(v) as Record<string, unknown>;
  const token = n.token;
  if (typeof token !== "string") throw new Error("The standing order has no token");
  const payee = v.map?.find(
    (e) => e.key.type === "scvSymbol" && e.key.value.toString() === "payee",
  );
  if (payee?.val.type !== "scvAddress") throw new Error("The standing order has no payee");
  return {
    token,
    payee: Address.fromScVal(payee.val).toString(),
    amount: BigInt(n.amount as bigint),
    periodSeconds: BigInt(n.period_seconds as bigint),
    payments: Number(n.payments),
    paymentsLeft: Number(n.payments_left),
    nextDue: BigInt(n.next_due as bigint),
  };
}

/** What the whole order commits: the amount of every payment times the number of payments. */
export const totalOf = (t: { readonly amount: bigint; readonly payments: number }): bigint =>
  t.amount * BigInt(t.payments);

/** Problems with terms that the contract would refuse at install, in plain words; empty when none. */
export function termsProblems(t: OrderTerms, minPeriod: bigint, maxPayments: number): string[] {
  const out: string[] = [];
  if (t.amount <= 0n || t.amount > I128_MAX) {
    out.push("The amount of each payment must be more than zero.");
  }
  if (!Number.isInteger(t.payments) || t.payments < 1 || t.payments > maxPayments) {
    out.push(`An order has from 1 to ${maxPayments} payments.`);
  }
  if (t.periodSeconds < minPeriod) {
    out.push(`The time between payments must be at least ${minPeriod} seconds.`);
  }
  if (t.periodSeconds > U64_MAX || t.firstDue > U64_MAX || t.firstDue < 0n) {
    out.push("A time is larger than the contract can hold.");
  } else if (
    t.payments >= 1 &&
    t.firstDue + BigInt(Math.max(t.payments - 1, 0)) * t.periodSeconds > U64_MAX
  ) {
    out.push("The last payment would be due at a time the contract cannot hold.");
  }
  if (t.amount > 0n && t.amount * BigInt(Math.max(t.payments, 1)) > I128_MAX) {
    out.push("The total of all payments is larger than a token amount can be.");
  }
  try {
    describeRecipient(t.payee);
  } catch {
    out.push("The payee is not a Stellar address (G, C or M).");
  }
  return out;
}
