import { Address, StrKey, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { describeRecipient } from "./payout.js";

/**
 * Simulation-reconciled decode.
 *
 * What a signer reads is the decode of the authorization: "pay 100 to Ana in token T". Whether the
 * token then does what that says is up to the token's code. The simulation runs that code, and a
 * well-behaved token reports each movement as a transfer event (SEP-41). This module compares the
 * transfer events of a simulation with the transfers the decode names, line by line (token, from,
 * to, amount), and reports every difference. A difference blocks the proposal: either the decode
 * hides something or the token does more than the decode says.
 *
 * What this proves and what it does not: it proves that the events the token emitted in this
 * simulation equal the decoded transfers. It does not prove that a token emitting dishonest events
 * is honest (a token that announces 100 and moves 99 agrees with itself here), and it does not see
 * the state of the chain at the moment of execution, only at the moment of simulation.
 */

export interface TransferFact {
  /** The token contract. */
  readonly token: string;
  readonly from: string;
  /** The base address; a muxed id is not part of where the funds go. */
  readonly to: string;
  readonly amount: bigint;
}

/** Just the part of a simulation event this reads, so it can be tested without a node. */
export interface EventLike {
  readonly event: {
    readonly type: { readonly name: string };
    readonly contractId?: { readonly value: Uint8Array } | null;
    readonly body: {
      readonly value: { readonly topics: readonly xdr.ScVal[]; readonly data: xdr.ScVal };
    };
  };
}

const addr = (v: xdr.ScVal): string | undefined => {
  try {
    return Address.fromScVal(v).toString();
  } catch {
    return undefined;
  }
};

/** Every SEP-41 style transfer event (topics: "transfer", from, to[, asset]) in a list of simulation events. */
export function transferEventsOf(events: readonly EventLike[]): TransferFact[] {
  const out: TransferFact[] = [];
  for (const e of events) {
    if (e.event.type.name !== "contract" || !e.event.contractId) continue;
    const { topics, data } = e.event.body.value;
    if (topics.length < 3 || topics.length > 4) continue;
    let name: unknown;
    try {
      name = scValToNative(topics[0] as xdr.ScVal);
    } catch {
      continue;
    }
    if (name !== "transfer") continue;
    const from = addr(topics[1] as xdr.ScVal);
    const to = addr(topics[2] as xdr.ScVal);
    if (!from || !to) continue;
    let native: unknown;
    try {
      native = scValToNative(data);
    } catch {
      continue;
    }
    const amount =
      typeof native === "bigint"
        ? native
        : native &&
            typeof native === "object" &&
            typeof (native as { amount?: unknown }).amount === "bigint"
          ? (native as { amount: bigint }).amount
          : undefined;
    if (amount === undefined) continue;
    const token = StrKey.encodeContract(e.event.contractId.value as never);
    out.push({ token, from, to, amount });
  }
  return out;
}

/** The transfers the decode names: every `transfer(from == treasury, to, amount)` of an authorization tree. */
export function expectedTransfers(
  contexts: readonly {
    readonly contract: string;
    readonly function: string;
    readonly args: readonly xdr.ScVal[];
  }[],
  account: string,
): TransferFact[] {
  const out: TransferFact[] = [];
  for (const c of contexts) {
    if (c.function !== "transfer" || c.args.length !== 3) continue;
    const from = addr(c.args[0] as xdr.ScVal);
    const to = addr(c.args[1] as xdr.ScVal);
    const amount = scValToNative(c.args[2] as xdr.ScVal);
    if (from !== account || !to || typeof amount !== "bigint") continue;
    out.push({ token: c.contract, from, to: describeRecipient(to).base, amount });
  }
  return out;
}

export interface Reconciliation {
  readonly ok: boolean;
  readonly matched: number;
  /** One plain sentence per difference. */
  readonly mismatches: readonly string[];
}

const short = (a: string): string => `${a.slice(0, 6)}...${a.slice(-6)}`;
const key = (t: TransferFact): string => `${t.token}|${t.from}|${t.to}|${t.amount}`;

/**
 * Compare the transfers a simulation made with the ones the decode names. Both are multisets: order
 * does not matter, and the same payment twice must appear twice. Only transfers out of the treasury
 * are compared; movements between other addresses (a fee collector paying on) are not the treasury's.
 */
export function reconcileTransfers(
  expected: readonly TransferFact[],
  observed: readonly TransferFact[],
  account: string,
  unit: (token: string, amount: bigint) => string = (_t, a) => `${a} base units`,
): Reconciliation {
  const left = new Map<string, number>();
  for (const o of observed.filter((x) => x.from === account)) {
    left.set(key(o), (left.get(key(o)) ?? 0) + 1);
  }
  const mismatches: string[] = [];
  let matched = 0;
  const missing: TransferFact[] = [];
  for (const e of expected) {
    const n = left.get(key(e)) ?? 0;
    if (n > 0) {
      left.set(key(e), n - 1);
      matched++;
    } else missing.push(e);
  }
  const extra: TransferFact[] = [];
  for (const o of observed.filter((x) => x.from === account)) {
    const n = left.get(key(o)) ?? 0;
    if (n > 0) {
      left.set(key(o), n - 1);
      extra.push(o);
    }
  }
  for (const m of missing) {
    mismatches.push(
      `The decode says ${unit(m.token, m.amount)} goes to ${short(m.to)}, but the simulation shows no transfer of that amount to that address.`,
    );
  }
  for (const x of extra) {
    mismatches.push(
      `The simulation moves ${unit(x.token, x.amount)} from the treasury to ${short(x.to)}, which the decode does not show.`,
    );
  }
  return { ok: mismatches.length === 0, matched, mismatches };
}

/** A simulation that does not agree with the decode. Nothing is created or sent. */
export class ReconciliationFailed extends Error {
  readonly mismatches: readonly string[];
  constructor(stage: "draft" | "execution", mismatches: readonly string[]) {
    super(
      `${
        stage === "draft"
          ? "The simulation of this call does not match what the decode shows, so no proposal is created"
          : "The simulation of this transaction does not match what the signers approved, so it is not sent"
      }:\n${mismatches.map((m) => `- ${m}`).join("\n")}`,
    );
    this.name = "ReconciliationFailed";
    this.mismatches = mismatches;
  }
}
