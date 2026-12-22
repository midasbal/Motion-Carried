/**
 * How long an order can be, from what the network lets a stored entry live. One function, the
 * contract's own rule: the contract keeps an order's entry alive for the longer of the wait for
 * the first payment and the period, counted at the fastest ledger rate it assumes plus a margin,
 * and refuses an order that the network could not keep alive that long. The constants below are
 * the contract's (contracts/standing-order/src/lib.rs); a test compares them with the file the
 * contract's own tests also check.
 */

/** The fewest seconds one ledger is assumed to take, so a span of seconds needs this many ledgers at most. */
export const ASSUMED_FASTEST_LEDGER_SECONDS = 2;

/** Ledgers added to every span: 14 days at five seconds each. */
export const TTL_MARGIN_LEDGERS = 14 * 17_280;

/** The shortest period the contract accepts, in seconds. */
export const MIN_PERIOD_SECONDS = 60;

/** The most payments one order can have. */
export const MAX_PAYMENTS = 1_000;

/** Ledgers an entry must live to cover `seconds` of close time: the span at the fastest rate, rounded up, plus the margin. */
export const ledgersToCover = (seconds: bigint): bigint =>
  (seconds + BigInt(ASSUMED_FASTEST_LEDGER_SECONDS) - 1n) / BigInt(ASSUMED_FASTEST_LEDGER_SECONDS) +
  BigInt(TTL_MARGIN_LEDGERS);

/**
 * The longest time an entry may be asked to live, in ledgers, as the contract's host reports it:
 * the network's maximum entry time to live (`maxEntryTtl`, from its state archival settings) less
 * one, because a new entry counts its own ledger.
 */
export const hostMaxTtl = (maxEntryTtl: number): number => Math.max(0, maxEntryTtl - 1);

/** The longest span in seconds an order may wait or repeat for, given the network's maximum entry time to live. */
export function longestSpanSeconds(maxEntryTtl: number): bigint {
  const room = BigInt(hostMaxTtl(maxEntryTtl)) - BigInt(TTL_MARGIN_LEDGERS);
  return room > 0n ? room * BigInt(ASSUMED_FASTEST_LEDGER_SECONDS) : 0n;
}

/** True when the network lets an entry live long enough to cover `seconds`. */
export const spanFits = (seconds: bigint, maxEntryTtl: number): boolean =>
  ledgersToCover(seconds) <= BigInt(hostMaxTtl(maxEntryTtl));

/** A length of time in words, whole days and hours: "66 days 10 hours". */
export function spanText(seconds: bigint): string {
  const day = 86_400n;
  const days = seconds / day;
  const hours = (seconds % day) / 3_600n;
  const parts: string[] = [];
  if (days > 0n) parts.push(`${days} day${days === 1n ? "" : "s"}`);
  if (hours > 0n || days === 0n) parts.push(`${hours} hour${hours === 1n ? "" : "s"}`);
  return parts.join(" ");
}

/**
 * Why the contract would refuse an order, as one plain sentence, or undefined when it would accept
 * it: the wait for the first payment (zero when it is already due) and the period must both fit.
 */
export function lifetimeProblem(
  input: { readonly waitSeconds: bigint; readonly periodSeconds: bigint },
  maxEntryTtl: number,
): string | undefined {
  const longest = longestSpanSeconds(maxEntryTtl);
  const fits = (s: bigint): boolean => spanFits(s, maxEntryTtl);
  const wait = input.waitSeconds > 0n ? input.waitSeconds : 0n;
  if (fits(wait) && fits(input.periodSeconds)) return undefined;
  const what = !fits(input.periodSeconds)
    ? `a period of ${spanText(input.periodSeconds)}`
    : `a first payment ${spanText(wait)} from now`;
  return `The network keeps a stored entry alive for at most ${hostMaxTtl(maxEntryTtl)} ledgers at a time, so the contract would refuse ${what}: an order cannot wait or repeat for longer than ${spanText(longest)} today (${longest} seconds).`;
}
