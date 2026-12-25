import { PRICE_REFUSAL_MARK } from "@motion-carried/core";

/**
 * A set whose treasury cannot be created because the test network's fees are far above their usual
 * level is not a failure of the product and not a pass: it is skipped with the reason the product
 * itself gave (the one sentence naming the cause and the measured numbers). The first such refusal
 * a set meets is kept here for the rest of that set, which then skips what depended on it.
 */
export const priceBlock: { reason: string | undefined } = { reason: undefined };

/** The product's refusal inside some output (it starts "Creating this treasury costs" and ends "nothing was sent."), or undefined when there is none. */
export function priceRefusalIn(output: string): string | undefined {
  // The plan screen carries the cause on a line of its own; only the refusal itself names the cost and says nothing was sent.
  for (const line of output.split("\n")) {
    const start = line.indexOf("Creating this treasury costs");
    if (start < 0 || !line.includes(PRICE_REFUSAL_MARK)) continue;
    const end = line.indexOf("nothing was sent.", start);
    if (end >= 0) return line.slice(start, end + "nothing was sent.".length);
  }
  return undefined;
}

/** Remember a refusal seen in a command's output, for the set that is running. */
export function noteRefusalIn(output: string): void {
  priceBlock.reason ??= priceRefusalIn(output);
}

/** What a claim says when the treasury it needs was never made: the words every set's accessor throws with. */
const NEEDS_THE_MISSING = /is missing: an earlier setup failed|was not made, so this could not run/;

/**
 * Why a failed step is a SKIP because of the price refusal, or undefined when it is a real failure.
 * Only an error that carries the product's refusal sentence, or one that says it needs what the
 * refused creation would have made, is skipped: any other error stays a failure while the flag is
 * set, so a wrong decode or a tampered pool that was accepted is never hidden behind a price spike.
 */
export function priceSkipFor(error: string): string | undefined {
  const own = priceRefusalIn(error);
  if (own) return own;
  return priceBlock.reason !== undefined && NEEDS_THE_MISSING.test(error)
    ? priceBlock.reason
    : undefined;
}
