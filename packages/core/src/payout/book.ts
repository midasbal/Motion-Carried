import { describeRecipient } from "../accounts/payout.js";
import type { PayeeLine } from "./list.js";

/** An address this treasury has paid before, and how that is known. */
export interface KnownPayee {
  readonly address: string;
  /** Where the fact comes from: the chain, or the person's own book. The pool is never a source: it could say anything. */
  readonly source: "chain" | "book";
  /** A name only the person's own book can hold; it never leaves their machine. */
  readonly name?: string;
}

export interface PayeeFinding {
  readonly line: number;
  readonly address: string;
  readonly code: "first-payment" | "lookalike" | "lookalike-in-list" | "dust-sender";
  readonly severity: "info" | "critical" | "warning";
  readonly message: string;
}

/** Leading characters compared, counting the G (the first four after it are the part people read). */
export const LOOKALIKE_HEAD = 5;
export const LOOKALIKE_TAIL = 4;

const baseOf = (address: string): string => describeRecipient(address).base;

const dustReason = (d: ReadonlySet<string> | ReadonlyMap<string, string>, a: string): string => {
  const why = d instanceof Map ? d.get(a) : undefined;
  return why ? `: ${why}` : "";
};

/** Two different addresses that start and end with the same characters, as address poisoning relies on. */
export function lookalike(
  a: string,
  b: string,
  head: number = LOOKALIKE_HEAD,
  tail: number = LOOKALIKE_TAIL,
): boolean {
  if (a === b || a.length !== b.length) return false;
  return a.slice(0, head) === b.slice(0, head) && a.slice(-tail) === b.slice(-tail);
}

export interface LookalikeWindow {
  readonly head: number;
  readonly tail: number;
}

/** The part of an address people compare: its first and last characters. Two addresses can look alike only in one bucket. */
const bucketOf = (a: string, w: LookalikeWindow): string =>
  `${a.slice(0, w.head)}|${a.slice(-w.tail)}`;

/**
 * Compare a payee list with the addresses the treasury has paid before. A payee never paid is "first
 * payment" (information: it is the common, legitimate case). A new payee that starts and ends like
 * a known one is critical: the full addresses are named so the person can compare them. Nothing is
 * refused here; a critical finding needs the person to confirm it.
 */
export function checkPayees(
  lines: readonly PayeeLine[],
  known: readonly KnownPayee[],
  window: LookalikeWindow = { head: LOOKALIKE_HEAD, tail: LOOKALIKE_TAIL },
  /** Addresses flagged as dust senders: a set, or a map from address to the reason it was flagged. */
  dustSenders: ReadonlySet<string> | ReadonlyMap<string, string> = new Set(),
): PayeeFinding[] {
  const out: PayeeFinding[] = [];
  const knownSet = new Set(known.map((k) => k.address));
  const knownBuckets = new Map<string, KnownPayee[]>();
  for (const k of known) {
    const key = bucketOf(k.address, window);
    knownBuckets.set(key, [...(knownBuckets.get(key) ?? []), k]);
  }
  const seen = new Map<string, number>();
  for (const l of lines) {
    let base: string;
    try {
      base = baseOf(l.to);
    } catch {
      continue;
    }
    if (seen.has(base)) continue;
    seen.set(base, l.line);
    if (knownSet.has(base)) continue;
    if (dustSenders.has(base)) {
      out.push({
        line: l.line,
        address: base,
        code: "dust-sender",
        severity: "critical",
        message: `The pool's books list ${base} as the sender of tiny incoming transfers to this treasury (dust${dustReason(dustSenders, base)}) and say it was never paid by it. That is the pool's word, not something this check read from the chain. Planting such addresses in a history is how address-poisoning attacks get an address copied by mistake. Do not take it from the history: get the address from the payee directly.`,
      });
    }
    out.push({
      line: l.line,
      address: base,
      code: "first-payment",
      severity: "info",
      message: `${base} has not been paid by this treasury before.`,
    });
    for (const k of knownBuckets.get(bucketOf(base, window)) ?? []) {
      if (lookalike(base, k.address, window.head, window.tail)) {
        out.push({
          line: l.line,
          address: base,
          code: "lookalike",
          severity: "critical",
          message: `${base} starts and ends like ${k.address}${k.name ? ` (${k.name})` : ""}, which this treasury has paid before, but it is a different account. If you meant the earlier payee, the new address may be a look-alike made to be mistaken for it. Compare every character.`,
        });
        break;
      }
    }
  }
  // Two addresses of the list look alike only inside one bucket (same first and last characters), so the comparison is linear in the list, not quadratic.
  const buckets = new Map<string, string[]>();
  for (const base of seen.keys()) {
    const key = bucketOf(base, window);
    buckets.set(key, [...(buckets.get(key) ?? []), base]);
  }
  for (const group of buckets.values()) {
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i] as string;
        const b = group[j] as string;
        if (knownSet.has(a) && knownSet.has(b)) continue;
        if (lookalike(a, b, window.head, window.tail)) {
          out.push({
            line: seen.get(b) as number,
            address: b,
            code: "lookalike-in-list",
            severity: "warning",
            message: `${b} (line ${seen.get(b)}) starts and ends like ${a} (line ${seen.get(a)}) in the same list, but they are different accounts. Compare every character.`,
          });
        }
      }
    }
  }
  return out;
}

/** Known payees from the executed payments of earlier proposals (the pool's history). */
export function knownFromPayments(
  payments: readonly { readonly to: string }[],
  source: KnownPayee["source"],
): KnownPayee[] {
  const seen = new Set<string>();
  const out: KnownPayee[] = [];
  for (const p of payments) {
    let base: string;
    try {
      base = baseOf(p.to);
    } catch {
      continue;
    }
    if (seen.has(base)) continue;
    seen.add(base);
    out.push({ address: base, source });
  }
  return out;
}

/**
 * Dust senders that start and end like an address this treasury has paid: the poisoning attempts the
 * books can already see, whether or not anyone has tried to pay them.
 */
export function poisoningAttempts(
  dustSenders: readonly string[],
  known: readonly KnownPayee[],
  window: LookalikeWindow = { head: LOOKALIKE_HEAD, tail: LOOKALIKE_TAIL },
): { readonly sender: string; readonly imitates: string }[] {
  const out: { sender: string; imitates: string }[] = [];
  for (const s of dustSenders) {
    const hit = known.find((k) => lookalike(s, k.address, window.head, window.tail));
    if (hit) out.push({ sender: s, imitates: hit.address });
  }
  return out;
}
