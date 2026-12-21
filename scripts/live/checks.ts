/**
 * Small pure helpers the live scripts share: which errors are the network's own trouble, one retry
 * helper, and how a refusal is told apart from an unrelated failure. No network, so unit tests can
 * run them (checks.test.ts).
 */

/**
 * Errors that mean "the network or the public endpoint dropped the request", not "the product said
 * no". Named tokens only: a bare `50x` or the word `failed` would match messages by accident.
 */
export const TRANSIENT =
  /\b(?:fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|socket hang up|UND_ERR_[A-Z_]+|network timeout|request timed out|the operation was aborted|operation was aborted due to timeout|bad gateway|service unavailable|gateway time-?out)\b/i;

export const isTransient = (text: string): boolean => TRANSIENT.test(text);

/** A thrown value as text. The RPC client rejects with plain objects at times; they must not read "[object Object]". */
export function describeError(e: unknown): string {
  // A bug in code (not a refusal or a network failure) is no use without the place it came from.
  if (e instanceof TypeError || e instanceof RangeError || e instanceof ReferenceError) {
    const frames = (e.stack ?? "").split("\n").filter((l) => l.trimStart().startsWith("at "));
    return `${e.message} (${frames
      .slice(0, 3)
      .map((l) => l.trim())
      .join("; ")})`;
  }
  if (e instanceof Error) return e.message;
  if (typeof e === "string") return e;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

/**
 * Run `fn`; if it fails with a transient network error, run it once more after `delayMs`. Only for
 * a function that reads and never sends a transaction, posts to a pool or spends from a faucet: a
 * second try after a partial success would send twice. The claims harness applies it only to a
 * step marked `retry: "read-only"` (support.ts).
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: { attempts?: number; delayMs?: number } = {},
): Promise<T> {
  const attempts = opts.attempts ?? 2;
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= attempts || !isTransient(describeError(e))) throw e;
      await new Promise((r) => setTimeout(r, opts.delayMs ?? 500));
    }
  }
}

/**
 * The threshold policy's own refusal (contract error #3202): approvals below the rule's threshold.
 * A bare authorization failure does not match: the network gives it for many other causes.
 */
export const THRESHOLD_REFUSED = /Not enough signers approved|#3202\b/;

/** The network's refusal of a classic account used as a signer whose keys are too light. */
export const CLASSIC_WEIGHT_REFUSED = /do not reach its medium threshold/;

/** The network's refusal of an authorization that has already been used. */
export const NONCE_USED_REFUSED = /already used \(its nonce is consumed\)/;

export type RefusalVerdict =
  | { readonly kind: "refused"; readonly text: string }
  | { readonly kind: "other"; readonly text: string }
  | { readonly kind: "network"; readonly text: string };

/**
 * Decide whether a thrown value is the refusal a check expects. A network failure is never a
 * refusal, even when the pattern is loose: "fetch failed" or a timeout says nothing about the
 * product. Patterns should name the product's own plain text or a specific error code.
 */
export function judgeRefusal(e: unknown, expect: RegExp): RefusalVerdict {
  const detail = e instanceof Error ? (e as { detail?: string }).detail : undefined;
  const text = `${describeError(e)}${detail ? ` ${detail}` : ""}`;
  if (isTransient(text)) return { kind: "network", text };
  return { kind: expect.test(text) ? "refused" : "other", text };
}

/**
 * What a party was shown, as claim evidence. The text is split into lines, blank lines and
 * rules are dropped, each line is kept whole and at most `max` lines are shown, with the number
 * left out stated. An empty decode is a failure by itself: a claim that "B saw" nothing proves
 * nothing, and it must not pass with an empty string.
 */
export function decodeEvidence(shown: string | readonly string[], max = 12): string {
  const raw = typeof shown === "string" ? shown.split("\n") : [...shown];
  const lines = raw
    .map((l) => l.trim())
    .filter(
      (l) => l.length > 0 && !/^[-=_\u2500-\u257f]+$/.test(l) && !/^Fingerprint to compare/.test(l),
    );
  if (lines.length === 0) throw new Error("nothing was shown: the decode is empty");
  const head = lines.slice(0, max).join(" | ");
  return lines.length > max
    ? `${head} | (${lines.length - max} more lines not repeated here)`
    : head;
}

/**
 * The decode a command printed on standard error before it asked or signed: from the first
 * "Chunk n of m" heading to the last line of the proposal screen. Empty when none was printed.
 */
export function shownDecode(stderr: string): string[] {
  const all = stderr.split("\n");
  const start = all.findIndex((l) => /^Chunk \d+ of \d+/.test(l));
  if (start < 0) return [];
  const rest = all.slice(start);
  const end = rest.findIndex(
    (l) =>
      /^Approvals \(/.test(l) ||
      /^Checked against the chain now/.test(l) ||
      /^-{10,}$/.test(l.trim()),
  );
  return end < 0 ? rest : rest.slice(0, end);
}

/** The first 12 characters of an id: how the program itself names a proposal in a command. */
export const shortId = (id: string): string => id.slice(0, 12);

/** A value copied through JSON, as it travels between processes. */
export const roundTrip = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/**
 * What a signer must have been shown before signing a payout: every payee's whole address, each
 * amount with its unit, and the fingerprint to compare on another device. Throws naming what is
 * missing, so a decode that printed something else cannot pass as "on screen".
 */
export function assertDecodeShows(
  shown: readonly string[],
  payouts: readonly { readonly payee: string; readonly amount: number }[],
  unit = "XLM",
): void {
  const screen = shown.join("\n");
  const missing: string[] = [];
  for (const p of payouts) {
    if (!screen.includes(p.payee)) missing.push(`the whole address of the payee of ${p.amount}`);
    if (!new RegExp(`(^|[^0-9.])${p.amount} ${unit}\\b`).test(screen))
      missing.push(`the amount ${p.amount} ${unit}`);
  }
  if (!/Fingerprint to compare/.test(screen)) missing.push("the fingerprint to compare");
  if (missing.length > 0) throw new Error(`the decode on screen lacks ${missing.join(", ")}`);
}
