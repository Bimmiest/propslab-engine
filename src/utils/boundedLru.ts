/**
 * `text` as a string sharing no storage with anything else. A JSON round
 * trip builds a new string from the characters, where `slice`, `trim` and
 * concatenation may return a view of, or a rope over, their input.
 */
export function detached(text: string): string {
  return JSON.parse(JSON.stringify(text)) as string;
}

/** How a {@link BoundedLru} evicts. */
export interface BoundedLruOptions<V> {
  /** Told of each value that the limit evicts, for a value that holds memory no collector sees. */
  onEvict?: (value: V) => void;
  /** Evict the oldest entry, not the least recently used: a hit does not keep an entry. */
  insertionOrder?: boolean;
}

/**
 * A string-keyed cache of at most `limit` entries, least recently used evicted
 * first (oldest first with `insertionOrder`). See https://github.com/Bimmiest/propslab/blob/main/docs/adr/0004-bounded-time-format-cache.md.
 *
 * Each key is stored as a copy of its own (`detached`). A pattern or a format
 * cut out of a conf is, in V8, a view into the whole conf text, and a view kept
 * as a key keeps the whole text alive: 500 keys cut from megabyte confs held
 * gigabytes.
 */
export class BoundedLru<V> {
  private readonly map = new Map<string, V>();
  private readonly limit: number;
  private readonly onEvict: ((value: V) => void) | undefined;
  private readonly insertionOrder: boolean;

  constructor(limit: number, options: BoundedLruOptions<V> = {}) {
    this.limit = limit;
    this.onEvict = options.onEvict;
    this.insertionOrder = options.insertionOrder ?? false;
  }

  get size(): number {
    return this.map.size;
  }

  /** The cached value, or undefined when there is none. */
  get(key: string): V | undefined {
    if (!this.map.has(key)) return undefined;
    const hit = this.map.get(key) as V;
    if (!this.insertionOrder) {
      // Re-inserted so the Map's order is least-recently-used first.
      this.map.delete(key);
      this.map.set(key, hit);
    }
    return hit;
  }

  /** Cache `value` under a key that `get` did not find. A full cache evicts one entry first. */
  set(key: string, value: V): void {
    if (this.map.size >= this.limit) {
      const oldest = this.map.entries().next();
      if (!oldest.done) {
        this.map.delete(oldest.value[0]);
        this.onEvict?.(oldest.value[1]);
      }
    }
    this.map.set(detached(key), value);
  }

  /** The cached value, or `compute(key)` cached. */
  getOrCompute(key: string, compute: (key: string) => V): V {
    if (this.map.has(key)) return this.get(key) as V;
    const value = compute(key);
    this.set(key, value);
    return value;
  }

  clear(): void {
    this.map.clear();
  }
}
