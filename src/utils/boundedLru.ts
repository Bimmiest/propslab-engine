/**
 * A string-keyed cache of at most `limit` entries, least recently used evicted
 * first. See https://github.com/Bimmiest/propslab/blob/main/docs/adr/0004-bounded-time-format-cache.md.
 */
export class BoundedLru<V> {
  private readonly map = new Map<string, V>();
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  get size(): number {
    return this.map.size;
  }

  /** The cached value, or `compute(key)` cached. */
  getOrCompute(key: string, compute: (key: string) => V): V {
    if (this.map.has(key)) {
      const hit = this.map.get(key) as V;
      // Re-inserted so the Map's order is least-recently-used first.
      this.map.delete(key);
      this.map.set(key, hit);
      return hit;
    }
    const value = compute(key);
    if (this.map.size >= this.limit) {
      const oldest = this.map.keys().next();
      if (!oldest.done) this.map.delete(oldest.value);
    }
    this.map.set(key, value);
    return value;
  }
}
