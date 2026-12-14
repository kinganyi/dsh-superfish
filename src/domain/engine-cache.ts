/**
 * Layer 0 Pure Domain — Engine read cache primitives (v2.6 performance kernel).
 *
 * Design invariants:
 *  - ZERO external dependencies (no `node:*`, no `@deepseek-ai/*`, no React).
 *  - STRONG CONSISTENCY: every cache slot is keyed by storage generations
 *    (`controlGen` / `memoryGen` / `corpusGen`), so any committed write makes the slot
 *    unreachable on the next read (generation mismatch) — never a guess, never a TTL race.
 *  - BOUNDED MEMORY: a single slot cache holds at most ONE entry; the LRU is hard-capped
 *    at `ENGINE_LRU_MAX_CAPACITY` (64) slots so a long-lived process can never leak.
 *  - PURE DATA ONLY: callers MUST NOT cache methods that carry random values, side effects,
 *    fresh timestamps the caller depends on, or writes.
 */

/** Hard cap for any LRU instance (defense against accidental unbounded growth). */
export const ENGINE_LRU_MAX_CAPACITY = 64;

/** Portable single-slot cache (heartbeat-style "latest generation only" reads). */
export class EngineSingleSlotCache<K, V> {
  private key: K | undefined = undefined;
  private value: V | undefined = undefined;
  private hasValue = false;

  /** Returns the cached value only when `key` still equals the stored key. */
  get(key: K): V | undefined {
    return this.hasValue && this.key === key ? this.value : undefined;
  }

  set(key: K, value: V): V {
    this.key = key;
    this.value = value;
    this.hasValue = true;
    return value;
  }

  has(key: K): boolean {
    return this.hasValue && this.key === key;
  }

  clear(): void {
    this.key = undefined;
    this.value = undefined;
    this.hasValue = false;
  }

  get size(): number {
    return this.hasValue ? 1 : 0;
  }
}

/**
 * Bounded, generation-keyed LRU cache (Map insertion order = recency order).
 * Capacity is clamped into `[1, ENGINE_LRU_MAX_CAPACITY]`.
 */
export class EngineLruCache<K, V> {
  readonly capacity: number;
  private readonly store = new Map<K, V>();

  constructor(capacity: number) {
    const requested = Number.isFinite(capacity) ? Math.floor(capacity) : 1;
    this.capacity = Math.max(1, Math.min(ENGINE_LRU_MAX_CAPACITY, requested));
  }

  get(key: K): V | undefined {
    if (!this.store.has(key)) return undefined;
    const value = this.store.get(key) as V;
    // Refresh recency: delete + re-insert moves the entry to the tail.
    this.store.delete(key);
    this.store.set(key, value);
    return value;
  }

  set(key: K, value: V): V {
    if (this.store.has(key)) this.store.delete(key);
    this.store.set(key, value);
    while (this.store.size > this.capacity) {
      const oldest = this.store.keys().next();
      if (oldest.done === true) break;
      this.store.delete(oldest.value);
    }
    return value;
  }

  has(key: K): boolean {
    return this.store.has(key);
  }

  delete(key: K): boolean {
    return this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }

  get size(): number {
    return this.store.size;
  }
}

/**
 * Builds a deterministic cache key from primitive segments.
 * `null` / `undefined` collapse to `""`; objects must be serialized by the caller
 * (a `JSON.stringify` of a filter is deterministic because it is caller-owned).
 */
export function engineCacheKey(...segments: ReadonlyArray<string | number | boolean | null | undefined>): string {
  return segments.map((s) => (s === null || s === undefined ? "" : String(s))).join("\u0001");
}
