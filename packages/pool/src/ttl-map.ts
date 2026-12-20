/**
 * A map that forgets entries older than `ttlSeconds` and never holds more than `max` of them. It
 * replaces the hand-written "remember when, prune when it grows" blocks: what is stored is a time,
 * and `fresh` says whether a key was set recently.
 */
export class TtlMap<V = number> {
  private readonly entries = new Map<string, { at: number; value: V }>();

  constructor(
    private readonly ttlSeconds: number,
    private readonly max: number,
    private readonly now: () => number,
  ) {}

  /** True when `key` was set less than the time to live ago. */
  fresh(key: string): boolean {
    const e = this.entries.get(key);
    return e !== undefined && this.now() - e.at < this.ttlSeconds;
  }

  /** The value of a key that is still fresh. */
  get(key: string): V | undefined {
    const e = this.entries.get(key);
    return e !== undefined && this.now() - e.at < this.ttlSeconds ? e.value : undefined;
  }

  set(key: string, value: V): void {
    this.entries.delete(key);
    this.entries.set(key, { at: this.now(), value });
    if (this.entries.size <= this.max) return;
    const t = this.now();
    for (const [k, e] of this.entries) if (t - e.at >= this.ttlSeconds) this.entries.delete(k);
    // Still over: drop the oldest, so the map never grows past its cap.
    for (const k of this.entries.keys()) {
      if (this.entries.size <= this.max) break;
      this.entries.delete(k);
    }
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  get size(): number {
    return this.entries.size;
  }
}
