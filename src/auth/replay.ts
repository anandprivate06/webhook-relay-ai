/**
 * In-memory seen-id cache for replay protection.
 *
 * Bounded (oldest entries are evicted first) and time-limited (entries expire after `ttlMs`).
 * State is per process and is lost on restart; combine with timestamp tolerance where the
 * sender supports it (Stripe, generic with `timestampHeader`).
 */
export class SeenIdCache {
  private readonly entries = new Map<string, number>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries = 100_000,
  ) {}

  /**
   * Record `id`. Returns `true` if it was already seen (a replay) and `false` if it is new.
   */
  checkAndAdd(id: string, now = Date.now()): boolean {
    const expires = this.entries.get(id);
    if (expires !== undefined && expires > now) return true;
    if (expires !== undefined) this.entries.delete(id);
    this.entries.set(id, now + this.ttlMs);
    this.prune(now);
    return false;
  }

  has(id: string, now = Date.now()): boolean {
    const expires = this.entries.get(id);
    return expires !== undefined && expires > now;
  }

  /** Remove an id (used when processing is rejected before it starts, so a retry is allowed). */
  delete(id: string): void {
    this.entries.delete(id);
  }

  get size(): number {
    return this.entries.size;
  }

  private prune(now: number): void {
    // Map iteration order is insertion order, so the oldest entries come first.
    for (const [k, exp] of this.entries) {
      if (this.entries.size <= this.maxEntries && exp > now) break;
      if (exp <= now || this.entries.size > this.maxEntries) this.entries.delete(k);
    }
  }
}
