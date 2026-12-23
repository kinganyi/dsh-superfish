/**
 * Module-level SWR cache, in-flight de-duplication, timeout policy and
 * write-after mutation domain invalidation for the SuperFish console client.
 *
 * Why a module singleton instead of a context/store:
 *  - `SuperfishMainPanel` is mounted from a keyed DSH host slot, so leaving the
 *    panel for a conversation unmounts the whole React tree. A module-scope map
 *    lives in the Electron Renderer for the process lifetime, therefore coming
 *    back to the panel hydrates the first frame from memory (0ms, zero flash).
 *  - Every page still owns its own state; this file only answers "do we already
 *    hold a fresh copy of GET `<path>`?" and "who must revalidate after a write?".
 *
 * Strictly browser standard APIs (`Map` / `Set` / `Promise` / `Date.now`).
 * Zero `node:*` imports, zero external DSH UI packages.
 */

/** One cached response: the payload plus its host envelope metadata. */
export interface SuperfishCacheEntry<T> {
  readonly data: T;
  /** Host envelope `meta.ts` (ISO timestamp of the read). */
  readonly ts: string;
  /** Renderer clock at the moment the payload was stored. */
  readonly fetchedAt: number;
  /** Host-side handler duration in ms (`meta.durationMs`). */
  readonly durationMs: number;
}

/** LRU capacity. Bounded so long sessions can never grow the map without limit. */
export const SUPERFISH_CACHE_LIMIT = 200;

/**
 * Insertion order doubles as recency order: a write re-inserts the key at the
 * newest slot, and eviction always drops the oldest key.
 */
const cacheEntries = new Map<string, SuperfishCacheEntry<unknown>>();

/** Shared GET promises, keyed by request path (query string included). */
const inFlight = new Map<string, Promise<unknown>>();

/**
 * Monotonic generation counter for the renderer cache. A write mutation bumps
 * it before dropping cache entries and in-flight reads, so a GET that was
 * already in flight before the write can never write its stale payload back
 * with a fresh timestamp.
 */
let cacheEpoch = 0;

/** Current cache generation; captured by `fetchSuperfish` before a GET awaits. */
export function superfishCacheEpoch(): number {
  return cacheEpoch;
}

/** Per-path change subscribers (used by `useSwrSuperfish`). */
const cacheListeners = new Map<string, Set<() => void>>();

// ──────────────────────────────────────────────────────────────────────────────
// Light UI position memory
// ──────────────────────────────────────────────────────────────────────────────

export type ConsoleTabMemory = import("./navigation.ts").ConsoleTabId;

export type SettingsGroupMemory =
  | "models"
  | "executors"
  | "storage"
  | "prefs"
  | "security"
  | "health"
  | "about";

/**
 * The last UI coordinates the human was looking at. Kept in module scope so a
 * panel remount lands back on the same tab / settings group / project instead of
 * resetting to the first tab.
 */
export const uiMemory: {
  lastActiveTab: ConsoleTabMemory;
  lastSettingsGroup: SettingsGroupMemory;
  lastProjectKey: string;
  compact: boolean;
} = {
  lastActiveTab: "home",
  lastSettingsGroup: "executors",
  lastProjectKey: "",
  compact: false,
};

// ──────────────────────────────────────────────────────────────────────────────
// Cache primitives
// ──────────────────────────────────────────────────────────────────────────────

export function peekSuperfishCache<T>(path: string): SuperfishCacheEntry<T> | undefined {
  return cacheEntries.get(path) as SuperfishCacheEntry<T> | undefined;
}

export function writeSuperfishCache<T>(path: string, entry: SuperfishCacheEntry<T>): void {
  if (!path) return;
  if (cacheEntries.has(path)) cacheEntries.delete(path);
  cacheEntries.set(path, entry as SuperfishCacheEntry<unknown>);
  while (cacheEntries.size > SUPERFISH_CACHE_LIMIT) {
    const oldest = cacheEntries.keys().next();
    if (oldest.done === true) break;
    cacheEntries.delete(oldest.value);
  }
}

export function dropSuperfishCache(path: string): void {
  cacheEpoch += 1;
  inFlight.delete(path);
  cacheEntries.delete(path);
}

/**
 * Start a new cache generation for `path` and detach any GET already in
 * flight for it, without deleting the current entry. Used before an
 * optimistic write so a pre-write response can neither be shared nor stored.
 */
export function barrierSuperfishCache(path: string): void {
  cacheEpoch += 1;
  inFlight.delete(path);
}

export function clearSuperfishCache(): void {
  cacheEpoch += 1;
  inFlight.clear();
  cacheEntries.clear();
}

export function superfishCacheSize(): number {
  return cacheEntries.size;
}

export function superfishCacheKeys(): readonly string[] {
  return [...cacheEntries.keys()];
}

/** Whether a held entry is still within its freshness window for `path`. */
export function isSuperfishCacheFresh(path: string, staleTimeMs: number): boolean {
  const entry = cacheEntries.get(path);
  if (!entry) return false;
  if (staleTimeMs <= 0) return false;
  return Date.now() - entry.fetchedAt <= staleTimeMs;
}

// ──────────────────────────────────────────────────────────────────────────────
// Change notification (lightweight pub/sub)
// ──────────────────────────────────────────────────────────────────────────────

export function subscribeSuperfishCache(path: string, listener: () => void): () => void {
  let bucket = cacheListeners.get(path);
  if (!bucket) {
    bucket = new Set<() => void>();
    cacheListeners.set(path, bucket);
  }
  bucket.add(listener);
  return () => {
    const current = cacheListeners.get(path);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) cacheListeners.delete(path);
  };
}

function notifySuperfishCache(path: string): void {
  const bucket = cacheListeners.get(path);
  if (!bucket) return;
  for (const listener of [...bucket]) {
    try {
      listener();
    } catch {
      // A subscriber must never break the notification fan-out.
    }
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// In-flight de-duplication (single flight per GET path)
// ──────────────────────────────────────────────────────────────────────────────

export function peekSuperfishInflight<T>(path: string): Promise<T> | undefined {
  return inFlight.get(path) as Promise<T> | undefined;
}

export function trackSuperfishInflight<T>(path: string, promise: Promise<T>): void {
  inFlight.set(path, promise as Promise<unknown>);
}

export function releaseSuperfishInflight(path: string, promise: unknown): void {
  if (inFlight.get(path) === promise) inFlight.delete(path);
}

// ──────────────────────────────────────────────────────────────────────────────
// Timeout policy
// ──────────────────────────────────────────────────────────────────────────────

export const SUPERFISH_DEFAULT_TIMEOUT_MS = 12_000;
export const SUPERFISH_LONG_TIMEOUT_MS = 45_000;

/**
 * Remote-station control-plane fallback budgets (v3.2). Probe / initialize are long SSH
 * round-trips: the server caps the probe op at 90s and initialize at 230s, and initialize
 * first runs another probe (up to 90s) plus transport staging (TEMP query 15s + SCP 30s).
 * The client waits longer than that worst case instead of reporting a fake TIMEOUT while
 * the host keeps writing the remote side. These are per-path fallbacks only: ordinary
 * requests stay at 12s and every other long-running endpoint stays at 45s.
 */
export const SUPERFISH_STATION_PROBE_TIMEOUT_MS = 150_000;
export const SUPERFISH_STATION_INITIALIZE_TIMEOUT_MS = 420_000;
/** Manual one-round poll can run several SSH ops (status / enqueue / fetch / ack). */
export const SUPERFISH_STATION_POLL_TIMEOUT_MS = 300_000;

/** Station control paths with their own fallback budget; null for every other path. */
function stationControlTimeoutMs(pathname: string): number | null {
  const match = /^\/stations\/[^/]+\/(probe|initialize|poll)$/.exec(pathname);
  if (!match) return null;
  if (match[1] === "probe") return SUPERFISH_STATION_PROBE_TIMEOUT_MS;
  if (match[1] === "initialize") return SUPERFISH_STATION_INITIALIZE_TIMEOUT_MS;
  return SUPERFISH_STATION_POLL_TIMEOUT_MS;
}

function splitRequestPath(path: string): { pathname: string; query: string } {
  const qIndex = path.indexOf("?");
  if (qIndex < 0) return { pathname: path, query: "" };
  return { pathname: path.slice(0, qIndex), query: path.slice(qIndex + 1) };
}

/**
 * Long-running endpoints that legitimately exceed the interactive budget.
 * These always run on an explicit human click/migration poll, never on first paint.
 */
export function isSuperfishLongRunningPath(path: string): boolean {
  const { pathname, query } = splitRequestPath(path);
  if (pathname === "/doctor" && /(^|&)verifyChain=1(&|$)/.test(query)) return true;
  if (pathname === "/backup/run") return true;
  if (pathname === "/storage/reconcile") return true;
  if (pathname.startsWith("/storage/relocate/")) return true;
  if (pathname.startsWith("/analysis/batches/")) return true;
  if (pathname.startsWith("/executors/") && (pathname.endsWith("/probe") || pathname.endsWith("/dispatch"))) {
    return true;
  }
  // v3.2 remote stations: probe / initialize / poll may block on an SSH round-trip or worker boot.
  if (/^\/stations\/[^/]+\/(?:probe|initialize|poll)$/.test(pathname)) return true;
  if (pathname === "/vault/rebuild" || pathname === "/graph/build-links") return true;
  return false;
}

export function resolveSuperfishTimeoutMs(path: string, explicitTimeoutMs?: number): number {
  if (typeof explicitTimeoutMs === "number" && Number.isFinite(explicitTimeoutMs) && explicitTimeoutMs > 0) {
    return Math.trunc(explicitTimeoutMs);
  }
  const stationBudget = stationControlTimeoutMs(splitRequestPath(path).pathname);
  if (stationBudget !== null) return stationBudget;
  return isSuperfishLongRunningPath(path) ? SUPERFISH_LONG_TIMEOUT_MS : SUPERFISH_DEFAULT_TIMEOUT_MS;
}

// ──────────────────────────────────────────────────────────────────────────────
// Freshness policy (per-endpoint `staleTimeMs` defaults)
// ──────────────────────────────────────────────────────────────────────────────

export const SUPERFISH_DEFAULT_STALE_TIME_MS = 10_000;

const STALE_TIME_RULES: ReadonlyArray<{ readonly prefix: string; readonly staleTimeMs: number }> = [
  { prefix: "/llm/models", staleTimeMs: 120_000 },
  { prefix: "/graph/dual-brain", staleTimeMs: 60_000 },
  { prefix: "/bots/brief", staleTimeMs: 60_000 },
  { prefix: "/vault/docs", staleTimeMs: 30_000 },
  { prefix: "/vault/broken-links", staleTimeMs: 30_000 },
  { prefix: "/vault/batches", staleTimeMs: 20_000 },
  { prefix: "/settings/overview", staleTimeMs: 30_000 },
  { prefix: "/doctor", staleTimeMs: 30_000 },
  { prefix: "/corpus/overview", staleTimeMs: 15_000 },
  { prefix: "/storage/locations", staleTimeMs: 15_000 },
  { prefix: "/storage/reconcile", staleTimeMs: 30_000 },
  { prefix: "/overview", staleTimeMs: 15_000 },
  { prefix: "/health", staleTimeMs: 15_000 },
  { prefix: "/evolution/inbox", staleTimeMs: 10_000 },
  { prefix: "/evolution/tasks", staleTimeMs: 15_000 },
  { prefix: "/memories", staleTimeMs: 30_000 },
  { prefix: "/functions", staleTimeMs: 30_000 },
  { prefix: "/bots", staleTimeMs: 30_000 },
  { prefix: "/stations", staleTimeMs: 15_000 },
  { prefix: "/sessions", staleTimeMs: 20_000 },
  { prefix: "/projects", staleTimeMs: 10_000 },
  { prefix: "/rooms", staleTimeMs: 10_000 },
];

export function resolveSuperfishStaleTimeMs(path: string): number {
  const { pathname } = splitRequestPath(path);
  for (const rule of STALE_TIME_RULES) {
    if (pathname === rule.prefix || pathname.startsWith(`${rule.prefix}/`)) {
      return rule.staleTimeMs;
    }
  }
  return SUPERFISH_DEFAULT_STALE_TIME_MS;
}

// ──────────────────────────────────────────────────────────────────────────────
// Write-after invalidation (6 resource domains)
// ──────────────────────────────────────────────────────────────────────────────

interface MutationDomainRule {
  /** First path segment(s) whose successful writes fan out into `invalidate`. */
  readonly resources: readonly string[];
  /** Cache key prefixes to drop (and to revalidate on every live subscriber). */
  readonly invalidate: readonly string[];
}

const MUTATION_DOMAIN_RULES: readonly MutationDomainRule[] = [
  {
    resources: ["projects", "rooms", "sessions", "key-results", "streams", "goals"],
    invalidate: ["/projects", "/rooms", "/sessions", "/key-results", "/overview", "/stations"],
  },
  {
    resources: ["bots", "functions"],
    // BOT rename changes read-time JOIN names in rosters, sessions and stream leaders, so the
    // write must also invalidate project/session caches (v3.1).
    invalidate: ["/bots", "/functions", "/overview", "/graph/dual-brain", "/projects", "/sessions"],
  },
  {
    resources: ["stations"],
    // Station registry / probe / initialize / enable writes change the settings overview, the
    // BOT runtime-location view and project rosters that read the station label (v3.2).
    invalidate: ["/stations", "/settings/overview", "/overview", "/bots", "/projects"],
  },
  {
    resources: ["memories", "vault", "graph"],
    invalidate: ["/memories", "/vault", "/graph", "/overview"],
  },
  {
    resources: ["evolution", "analysis", "approvals"],
    invalidate: ["/evolution", "/analysis", "/approvals", "/overview", "/memories"],
  },
  {
    resources: ["settings", "executors", "policies", "flagship", "backup"],
    invalidate: ["/settings", "/executors", "/policies", "/flagship", "/backup", "/overview"],
  },
  {
    resources: ["corpus", "storage"],
    invalidate: ["/corpus", "/storage", "/overview", "/vault"],
  },
  {
    resources: ["attention", "notify"],
    invalidate: ["/attention", "/overview"],
  },
];

const FALLBACK_INVALIDATION: readonly string[] = ["/overview"];

function keyMatchesPrefix(key: string, prefix: string): boolean {
  if (key === prefix) return true;
  if (key.startsWith(`${prefix}?`)) return true;
  return key.startsWith(`${prefix}/`);
}

export function resolveSuperfishInvalidationPrefixes(path: string): readonly string[] {
  const { pathname } = splitRequestPath(path);
  const head = (pathname.split("/").filter(Boolean)[0] ?? "").toLowerCase();
  if (!head) return FALLBACK_INVALIDATION;
  for (const rule of MUTATION_DOMAIN_RULES) {
    if (rule.resources.includes(head)) return rule.invalidate;
  }
  return FALLBACK_INVALIDATION;
}

/**
 * Drop every cached GET under the mutated resource domain and tell live
 * subscribers to revalidate silently. Returns the invalidated prefixes so
 * callers (and tests) can assert the mapping.
 */
export function invalidateSuperfishByMutation(path: string): readonly string[] {
  const prefixes = resolveSuperfishInvalidationPrefixes(path);
  cacheEpoch += 1;
  const touched = new Set<string>();

  // A read started before this write must not be reused by a subscriber's
  // revalidation, nor be allowed to repopulate the cache afterwards.
  for (const key of [...inFlight.keys()]) {
    if (prefixes.some((prefix) => keyMatchesPrefix(key, prefix))) inFlight.delete(key);
  }
  for (const key of [...cacheEntries.keys()]) {
    if (prefixes.some((prefix) => keyMatchesPrefix(key, prefix))) {
      cacheEntries.delete(key);
      touched.add(key);
    }
  }
  for (const key of cacheListeners.keys()) {
    if (prefixes.some((prefix) => keyMatchesPrefix(key, prefix))) {
      touched.add(key);
    }
  }
  for (const key of touched) notifySuperfishCache(key);
  return prefixes;
}

/** Force every live subscriber of `path` to revalidate (used after in-place mutations). */
export function notifySuperfishCachePath(path: string): void {
  cacheEpoch += 1;
  inFlight.delete(path);
  if (cacheEntries.has(path)) cacheEntries.delete(path);
  notifySuperfishCache(path);
}
