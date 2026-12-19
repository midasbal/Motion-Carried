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
  if (e instanceof Error) return e.message;
  if (typeof e === "string") return e;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

/** Run `fn`; if it fails with a transient network error, run it once more after `delayMs`. */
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

/** The product's own words for an approval set below the rule's threshold (error #3202), the host's authorization failure, or its refusal of a classic account used as a signer. */
export const THRESHOLD_REFUSED =
  /Not enough signers approved|Authorization failed|#3202|do not reach its medium threshold/i;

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
