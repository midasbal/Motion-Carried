/** Fixed-window counter per key, in memory. Right for one always-on process. */
export class RateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowSeconds: number,
    private readonly now: () => number,
    private readonly maxKeys = 20_000,
  ) {}

  /** Count one request for `key`. `retryAfter` is in whole seconds. */
  hit(key: string): { ok: true } | { ok: false; retryAfter: number } {
    const t = this.now();
    const w = this.windows.get(key);
    if (!w || t - w.start >= this.windowSeconds) {
      if (this.windows.size >= this.maxKeys) {
        this.sweep();
        // Still full of live windows: forget the oldest one, so the map never grows past its cap.
        if (this.windows.size >= this.maxKeys) {
          const oldest = this.windows.keys().next();
          if (!oldest.done) this.windows.delete(oldest.value);
        }
      }
      this.windows.delete(key);
      this.windows.set(key, { start: t, count: 1 });
      return { ok: true };
    }
    if (w.count >= this.limit) {
      return { ok: false, retryAfter: Math.max(1, this.windowSeconds - (t - w.start)) };
    }
    w.count += 1;
    return { ok: true };
  }

  /** Forget windows that have ended. */
  sweep(): void {
    const t = this.now();
    for (const [k, w] of this.windows)
      if (t - w.start >= this.windowSeconds) this.windows.delete(k);
  }
}
