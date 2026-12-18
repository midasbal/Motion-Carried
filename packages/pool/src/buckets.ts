/**
 * A token bucket per key, in memory: `burst` sends at once, then one more every `refillSeconds`.
 * Used to keep the pool from being aimed at one receiver faster than a receiver could want.
 */
export class TokenBuckets {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  constructor(
    private readonly burst: number,
    private readonly refillSeconds: number,
    private readonly now: () => number,
    private readonly maxKeys = 5000,
  ) {}

  private level(key: string): { tokens: number; at: number } {
    const t = this.now();
    const b = this.buckets.get(key) ?? { tokens: this.burst, at: t };
    const grown = Math.floor((t - b.at) / this.refillSeconds);
    if (grown > 0) {
      b.tokens = Math.min(this.burst, b.tokens + grown);
      b.at += grown * this.refillSeconds;
    }
    if (b.tokens >= this.burst) b.at = t;
    return b;
  }

  /** Take one token. When there is none, `waitSeconds` says when one will be there. */
  take(key: string): { ok: true } | { ok: false; waitSeconds: number } {
    const b = this.level(key);
    if (b.tokens < 1) {
      return { ok: false, waitSeconds: Math.max(1, this.refillSeconds - (this.now() - b.at)) };
    }
    b.tokens -= 1;
    this.remember(key, b);
    return { ok: true };
  }

  /** Put back a token taken for a send that did not happen. */
  give(key: string): void {
    const b = this.buckets.get(key);
    if (b) b.tokens = Math.min(this.burst, b.tokens + 1);
  }

  private remember(key: string, b: { tokens: number; at: number }): void {
    this.buckets.delete(key);
    this.buckets.set(key, b);
    if (this.buckets.size > this.maxKeys) {
      // Forget the oldest key. A full bucket is what an unknown key starts with anyway.
      const oldest = this.buckets.keys().next();
      if (!oldest.done) this.buckets.delete(oldest.value);
    }
  }
}
