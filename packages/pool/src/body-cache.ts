/**
 * Response bodies kept for a short while, bounded by what they weigh and not only by how many there
 * are: one treasury's statement can be large, so a count alone would let a few big books take the
 * pool's memory. The oldest bodies go first, and a body bigger than the whole allowance is not kept.
 */
export class BodyCache {
  private readonly entries = new Map<string, { at: number; body: string; bytes: number }>();
  private held = 0;

  constructor(
    private readonly maxBytes: number,
    private readonly maxEntries: number,
  ) {}

  get(key: string): { at: number; body: string } | undefined {
    return this.entries.get(key);
  }

  set(key: string, body: string, at: number): void {
    this.drop(key);
    const bytes = Buffer.byteLength(body);
    if (bytes > this.maxBytes) return;
    this.entries.set(key, { at, body, bytes });
    this.held += bytes;
    for (const oldest of this.entries.keys()) {
      if (this.held <= this.maxBytes && this.entries.size <= this.maxEntries) break;
      this.drop(oldest);
    }
  }

  private drop(key: string): void {
    const e = this.entries.get(key);
    if (!e) return;
    this.held -= e.bytes;
    this.entries.delete(key);
  }

  get bytes(): number {
    return this.held;
  }

  get size(): number {
    return this.entries.size;
  }
}
