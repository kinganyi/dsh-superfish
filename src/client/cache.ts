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

// ──────────────────────────────────────────────────────────────────────────────
// Credential & sensitive key hard blacklist (`03` §6.2(3))
// ──────────────────────────────────────────────────────────────────────────────

/**
 * Paths/keys matching any pattern here NEVER enter the SWR memory map, never share an
 * in-flight promise, never subscribe by cache key, and must never be persisted to
 * localStorage / sessionStorage / IndexedDB. `fetch` already runs with `cache: 'no-store'`.
 */
export const NEVER_CACHE_PATTERNS: readonly RegExp[] = Object.freeze([
  /\/credentials?(?:\/|[?#]|$)/i,
  /\/library\/reveal(?:[/?#]|$)/i,
  /\/credential[s]?\/.+\/reveal/i,
  /\/(?:password|passwords|passwd|secret|secrets)(?:\/|[?#]|$)/i,
  /\/(?:tokens?)(?:\/|[?#]|$)/i,
  /(?:^|[\/_.?=&:-])(api[-_]?key|private[-_]?key|access[-_]?token|refresh[-_]?token)(?:$|[\/_.?=&:-])/i,
  /[?&](?:password|passwd|secret|token|api_key|apikey|reveal|include_secret|includeSecret)(?:=|&|$)/i,
  /(?:凭据|密码|密钥)/,
  /^(?:credential|credentials|secret|token|sensitive):/i,
]);

/**
 * Pure predicate: returns `true` when `key` (an API path, cache key or full URL) targets
 * credentials/passwords/secrets/tokens or explicit sensitive markers and must never be cached.
 * Exported for `api.ts` / `routes-cache-map.ts` wiring and direct unit verification.
 */
export function isCredentialCacheKey(key: string): boolean {
  if (typeof key !== "string" || key.length === 0) return false;
  let normalized = key;
  try {
    normalized = key.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, "");
  } catch {
    normalized = key;
  }
  if (!normalized.startsWith("/")) normalized = `/${normalized}`;
  for (const pattern of NEVER_CACHE_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(normalized) || pattern.test(key)) return true;
  }
  return false;
}

/** Convenience inverse of `isCredentialCacheKey` for route-to-cache mapping tables. */
export function shouldSuperfishCachePath(path: string): boolean {
  return path.length > 0 && !isCredentialCacheKey(path);
}

/** Always returns `RequestInit` with `cache: 'no-store'` for sensitive or explicit reads. */
export function withSuperfishNoStoreInit(init: RequestInit = {}): RequestInit {
  return { ...init, cache: "no-store" };
}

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
  if (isCredentialCacheKey(path)) return undefined;
  return cacheEntries.get(path) as SuperfishCacheEntry<T> | undefined;
}

export function writeSuperfishCache<T>(path: string, entry: SuperfishCacheEntry<T>): void {
  if (!path || isCredentialCacheKey(path)) return;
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
  clearSuperfishTagCache();
}

export function superfishCacheSize(): number {
  return cacheEntries.size;
}

export function superfishCacheKeys(): readonly string[] {
  return [...cacheEntries.keys()];
}

/** Whether a held entry is still within its freshness window for `path`. */
export function isSuperfishCacheFresh(path: string, staleTimeMs: number): boolean {
  if (isCredentialCacheKey(path)) return false;
  const entry = cacheEntries.get(path);
  if (!entry) return false;
  if (staleTimeMs <= 0) return false;
  return Date.now() - entry.fetchedAt <= staleTimeMs;
}

// ──────────────────────────────────────────────────────────────────────────────
// Change notification (lightweight pub/sub)
// ──────────────────────────────────────────────────────────────────────────────

export function subscribeSuperfishCache(path: string, listener: () => void): () => void {
  if (isCredentialCacheKey(path)) return () => {};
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
  if (isCredentialCacheKey(path)) return undefined;
  return inFlight.get(path) as Promise<T> | undefined;
}

export function trackSuperfishInflight<T>(path: string, promise: Promise<T>): void {
  if (isCredentialCacheKey(path)) return;
  inFlight.set(path, promise as Promise<unknown>);
}

export function releaseSuperfishInflight(path: string, promise: unknown): void {
  if (inFlight.get(path) === promise) inFlight.delete(path);
}

/** Read-only view of in-flight keys (for diagnostics and privacy tests). */
export function superfishInflightKeys(): readonly string[] {
  return [...inFlight.keys()];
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

/**
 * Agent Link device probe budget for the exact `POST /agent-links/probe` request. When `app`
 * is omitted the host verifies link applications sequentially:
 *  - local: Codex initialization waits up to 20s; each ACP verification may spend up to 15s
 *    on the handshake and up to 120s on the follow-up capability `session/list` call;
 *  - remote: a DSH check makes two 60s tunnel RPCs (plus up to 15s tunnel readiness), and
 *    Codex plus the three ACP apps each make one 60s remote-bridge verify call.
 * 480s covers those serial per-app ceilings with headroom for bridge discovery/startup and
 * cleanup. Explicit timeout overrides still win, and other or similarly-prefixed paths keep
 * their existing budgets.
 */
export const SUPERFISH_AGENT_LINK_PROBE_TIMEOUT_MS = 480_000;

/**
 * Agent Link session-bridge send budget for the exact `POST /agent-links/session-bridge-send`
 * request. The host waits up to 180s for the target session's real signed reply, so 210s leaves
 * headroom instead of reporting a fake TIMEOUT at the 12s interactive default. Explicit timeout
 * overrides still win, and every other or similarly-prefixed path keeps its existing budget.
 */
export const SUPERFISH_AGENT_LINK_SESSION_BRIDGE_SEND_TIMEOUT_MS = 210_000;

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
  const { pathname } = splitRequestPath(path);
  const stationBudget = stationControlTimeoutMs(pathname);
  if (stationBudget !== null) return stationBudget;
  if (pathname === "/agent-links/probe") return SUPERFISH_AGENT_LINK_PROBE_TIMEOUT_MS;
  if (pathname === "/agent-links/session-bridge-send") return SUPERFISH_AGENT_LINK_SESSION_BRIDGE_SEND_TIMEOUT_MS;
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
// Explicit prefix invalidation rule table & write-after invalidation (`03` §6.2)
// ──────────────────────────────────────────────────────────────────────────────

/**
 * Pure data rule: maps request route prefixes (and optional regex path patterns) to cache
 * key prefixes that must be invalidated. Plain data so `routes-cache-map.ts` can merge or
 * extend it without code changes.
 */
export interface CachePrefixInvalidationRule {
  readonly id: string;
  /** Route prefixes matched by segment boundary (`/projects` matches `/projects/p1`, not `/projects-x`). */
  readonly fromPrefixes: readonly string[];
  /** Optional regex matchers against pathname (union with `fromPrefixes`). */
  readonly patterns?: readonly RegExp[];
  /** Cache resource key prefixes to invalidate (and revalidate on live subscribers). */
  readonly toPrefixes: readonly string[];
}

/**
 * `03` §6.2(1) first-segment mappings (every listed target prefix is present) unioned with the
 * pre-existing v2.x legacy cross-domain targets (`/stations` on projects/rooms, `/vault` on
 * storage/corpus, `/rooms` on rooms, etc.) so no existing cache contract regresses.
 * `03` §6.2(2) sub-path extras are appended as declarative `patterns` rules below.
 */
export const CACHE_PREFIX_INVALIDATION_RULES: readonly CachePrefixInvalidationRule[] = Object.freeze([
  {
    id: "sidebar-rail",
    fromPrefixes: ["/n1/rail", "/rail"],
    toPrefixes: ["/n1/rail", "/rail", "/inbox", "/tickets", "/attention"],
  },
  {
    id: "projects",
    fromPrefixes: ["/projects"],
    toPrefixes: ["/projects", "/overview", "/sessions", "/bots", "/artifacts", "/one-self", "/stations", "/rooms", "/key-results"],
  },
  {
    id: "artifacts",
    fromPrefixes: ["/artifacts", "/artifact-versions", "/annotations", "/materials"],
    toPrefixes: ["/artifacts", "/projects", "/overview", "/one-self", "/delivery"],
  },
  {
    id: "memberships",
    fromPrefixes: ["/memberships", "/agent-seats"],
    toPrefixes: ["/projects", "/bots", "/sessions", "/overview", "/avatars", "/orchestration"],
  },
  {
    id: "bots",
    fromPrefixes: ["/bots", "/functions"],
    toPrefixes: ["/bots", "/functions", "/skills", "/projects", "/overview", "/sessions", "/graph/dual-brain"],
  },
  {
    id: "sessions",
    fromPrefixes: ["/sessions", "/forward"],
    toPrefixes: ["/sessions", "/projects", "/overview", "/steering"],
  },
  {
    id: "steering",
    fromPrefixes: ["/steering", "/rooms", "/room-messages"],
    toPrefixes: ["/steering", "/projects", "/overview", "/inbox", "/tickets", "/rooms", "/stations", "/key-results"],
  },
  {
    id: "vault",
    fromPrefixes: ["/vault", "/knowledge"],
    toPrefixes: ["/vault", "/graph", "/truth", "/search", "/overview", "/library-study"],
  },
  {
    id: "memories",
    fromPrefixes: ["/memories", "/evolution"],
    toPrefixes: ["/memory", "/memories", "/evolution", "/graph", "/truth", "/one-self", "/overview"],
  },
  {
    id: "truth",
    fromPrefixes: ["/truth"],
    toPrefixes: ["/truth", "/memory", "/vault", "/graph", "/overview", "/one-self"],
  },
  {
    id: "library",
    fromPrefixes: ["/credentials", "/library"],
    toPrefixes: ["/library", "/projects", "/overview"],
  },
  {
    id: "capabilities",
    fromPrefixes: ["/capabilities", "/policies", "/approvals"],
    toPrefixes: ["/capabilities", "/policies", "/inbox", "/tickets", "/one-self", "/overview", "/settings"],
  },
  {
    id: "onboarding",
    fromPrefixes: ["/onboarding", "/kb-ingest"],
    toPrefixes: ["/onboarding", "/projects", "/streams", "/bots", "/sessions", "/vault", "/memory", "/overview", "/evolution"],
  },
  {
    id: "orchestration",
    fromPrefixes: ["/placements", "/orchestration", "/exec"],
    toPrefixes: ["/orchestration", "/placements", "/sessions", "/projects", "/overview", "/runtime-options"],
  },
  {
    id: "storage",
    fromPrefixes: ["/backups", "/storage", "/backup"],
    toPrefixes: ["/storage", "/backups", "/settings", "/overview", "/backup", "/vault", "/corpus"],
  },
  {
    id: "companion",
    fromPrefixes: ["/companion", "/one-self"],
    toPrefixes: ["/companion", "/one-self", "/overview"],
  },
  {
    id: "settings",
    fromPrefixes: ["/settings"],
    toPrefixes: ["/settings", "/overview", "/prefs"],
  },
  // Pre-existing v2.x resource heads retained so their writes keep invalidating their views.
  {
    id: "stations",
    fromPrefixes: ["/stations"],
    toPrefixes: ["/stations", "/settings/overview", "/overview", "/bots", "/projects"],
  },
  {
    id: "executors",
    fromPrefixes: ["/executors"],
    toPrefixes: ["/executors", "/settings", "/overview"],
  },
  {
    id: "flagship",
    fromPrefixes: ["/flagship"],
    toPrefixes: ["/flagship", "/settings", "/overview"],
  },
  {
    id: "corpus",
    fromPrefixes: ["/corpus"],
    toPrefixes: ["/corpus", "/storage", "/overview", "/vault"],
  },
  {
    id: "attention",
    fromPrefixes: ["/attention", "/notify"],
    toPrefixes: ["/attention", "/overview"],
  },
  {
    id: "analysis",
    fromPrefixes: ["/analysis"],
    toPrefixes: ["/analysis", "/evolution", "/overview", "/memories"],
  },
  {
    id: "key-results",
    fromPrefixes: ["/key-results"],
    toPrefixes: ["/key-results", "/projects", "/overview", "/rooms"],
  },
  {
    id: "streams",
    fromPrefixes: ["/streams", "/goals"],
    toPrefixes: ["/streams", "/projects", "/overview", "/key-results"],
  },
  // `03` §6.2(2) / §6.2 table footnotes: cross-domain sub-path refinements (union on top).
  {
    id: "project-delivery-artifact-extra",
    fromPrefixes: [],
    patterns: [/^\/projects(?:\/|$)[^?]*\b(?:deliveries|artifacts)\b/],
    toPrefixes: ["/artifacts"],
  },
  {
    id: "project-kr-detail-extra",
    fromPrefixes: [],
    patterns: [/^\/projects(?:\/|$)[^?]*\b(?:key-results|proposals)\b/],
    toPrefixes: ["/key-results"],
  },
  {
    id: "one-self-model-config-extra",
    fromPrefixes: [],
    patterns: [/^\/(?:companion|one-self)(?:\/|$)[^?]*(?:model|config|pref)/i],
    toPrefixes: ["/settings"],
  },
]);

/** Alias names for callers importing rule tables under common names. */
export const CACHE_INVALIDATION_RULES = CACHE_PREFIX_INVALIDATION_RULES;
export const PREFIX_INVALIDATION_RULES = CACHE_PREFIX_INVALIDATION_RULES;

/** `03` §6.2(3) wider safe fallback for unmapped write paths. */
export const CACHE_FALLBACK_INVALIDATION_PREFIXES: readonly string[] = Object.freeze([
  "/overview",
  "/projects",
  "/sessions",
  "/bots",
  "/one-self",
]);

function normalizeRulePrefix(prefix: string): string {
  let p = prefix.trim();
  if (!p) return "";
  if (!p.startsWith("/")) p = `/${p}`;
  while (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return p;
}

function normalizeRulePathname(prefixOrKey: string): string {
  let s = String(prefixOrKey ?? "").trim();
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, "");
  const qIdx = s.search(/[?#]/);
  if (qIdx >= 0) s = s.slice(0, qIdx);
  return normalizeRulePrefix(s);
}

/** Segment-boundary prefix match (`/projects` matches `/projects`, `/projects/1`, `/projects?x=1`). */
export function matchesCacheKeyPrefix(key: string, prefix: string): boolean {
  const p = normalizeRulePrefix(prefix);
  if (!p || !key) return false;
  if (key === p) return true;
  if (key.startsWith(`${p}?`) || key.startsWith(`${p}#`)) return true;
  return key.startsWith(`${p}/`);
}

function ruleMatchesPathname(rule: CachePrefixInvalidationRule, pathname: string): boolean {
  for (const from of rule.fromPrefixes) {
    const p = normalizeRulePrefix(from);
    if (p && (pathname === p || pathname.startsWith(`${p}/`))) return true;
  }
  if (rule.patterns) {
    for (const re of rule.patterns) {
      re.lastIndex = 0;
      if (re.test(pathname)) return true;
    }
  }
  return false;
}

interface ResolvedRuleMatch {
  readonly prefixes: readonly string[];
  readonly ownDomainPrefixes: readonly string[];
  readonly matchedAny: boolean;
}

function matchRulesForPath(pathname: string, rules: readonly CachePrefixInvalidationRule[]): ResolvedRuleMatch {
  const targets = new Set<string>();
  const ownDomains = new Set<string>();
  let matchedAny = false;

  for (const rule of rules) {
    if (!ruleMatchesPathname(rule, pathname)) continue;
    matchedAny = true;
    for (const to of rule.toPrefixes) {
      const t = normalizeRulePrefix(to);
      if (t) targets.add(t);
    }
    // Own-domain in-flight cleanup only uses direct route prefix matches (not cross-domain fan-out).
    for (const from of rule.fromPrefixes) {
      const p = normalizeRulePrefix(from);
      if (p && (pathname === p || pathname.startsWith(`${p}/`))) ownDomains.add(p);
    }
  }

  if (!matchedAny) {
    return {
      prefixes: CACHE_FALLBACK_INVALIDATION_PREFIXES,
      ownDomainPrefixes: [`/${(pathname.split("/").filter(Boolean)[0] ?? "").toLowerCase()}`],
      matchedAny: false,
    };
  }
  return {
    prefixes: [...targets],
    ownDomainPrefixes: ownDomains.size > 0 ? [...ownDomains] : [`/${pathname.split("/").filter(Boolean)[0] ?? ""}`],
    matchedAny: true,
  };
}

/**
 * Pure resolution: given a route prefix or full key (`/settings/theme`, `projects/p1`, ...) and
 * optional custom rule table, returns deduplicated cache key prefixes to invalidate. Pure
 * over `(prefixOrKey, rules)` — never reads or mutates the live cache maps.
 */
export function resolveCacheInvalidation(
  prefixOrKey: string,
  rules: readonly CachePrefixInvalidationRule[] = CACHE_PREFIX_INVALIDATION_RULES,
): readonly string[] {
  const pathname = normalizeRulePathname(prefixOrKey);
  if (!pathname) return rules === CACHE_PREFIX_INVALIDATION_RULES ? CACHE_FALLBACK_INVALIDATION_PREFIXES : [];
  return matchRulesForPath(pathname, rules).prefixes;
}

/** Backward-compatible invalidation mapping entry used by `api.ts` and existing tests. */
export function resolveSuperfishInvalidationPrefixes(path: string): readonly string[] {
  return resolveCacheInvalidation(path);
}

/**
 * Imperatively invalidate cache entries (and by default matching in-flight reads) under the
 * given cache key prefix or list of prefixes, bumping `cacheEpoch` so pre-invalidation GETs
 * cannot write back and notifying every live subscriber of matching keys immediately.
 */
export function invalidateByPrefix(
  prefixOrPrefixes: string | readonly string[],
  options?: { readonly dropInFlight?: boolean },
): readonly string[] {
  const raw = typeof prefixOrPrefixes === "string" ? [prefixOrPrefixes] : prefixOrPrefixes;
  const prefixes: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const p = normalizeRulePrefix(String(item ?? ""));
    if (p && !seen.has(p)) {
      seen.add(p);
      prefixes.push(p);
    }
  }
  if (prefixes.length === 0) return prefixes;

  cacheEpoch += 1;
  const dropInFlight = options?.dropInFlight !== false;
  const touched = new Set<string>();

  if (dropInFlight) {
    for (const key of [...inFlight.keys()]) {
      if (prefixes.some((p) => matchesCacheKeyPrefix(key, p))) inFlight.delete(key);
    }
  }
  for (const key of [...cacheEntries.keys()]) {
    if (prefixes.some((p) => matchesCacheKeyPrefix(key, p))) {
      cacheEntries.delete(key);
      touched.add(key);
    }
  }
  for (const key of cacheListeners.keys()) {
    if (prefixes.some((p) => matchesCacheKeyPrefix(key, p))) touched.add(key);
  }
  for (const key of touched) notifySuperfishCache(key);
  return prefixes;
}

const warnedUnmappedHeads = new Set<string>();

/**
 * Write-after invalidation (`api.ts` calls this after any successful non-GET request):
 *  - Cached entries and live SWR subscribers are invalidated across the full rule-table target set
 *    (plus sub-path extras), so users never keep looking at deleted/renamed items.
 *  - In-flight promises are detached only for the request's own domain prefixes (`ownDomainPrefixes`)
 *    to preserve unrelated domains' shared in-flight reads (`o02` BUG-FE1 contract); `cacheEpoch` is
 *    still bumped so ANY pre-write in-flight response cannot write its stale payload back.
 *  - Unmapped paths get the wider `CACHE_FALLBACK_INVALIDATION_PREFIXES` and a once-per-domain dev warning.
 */
export function invalidateSuperfishByMutation(path: string): readonly string[] {
  const pathname = normalizeRulePathname(path);
  const match = matchRulesForPath(pathname, CACHE_PREFIX_INVALIDATION_RULES);
  const prefixes = match.prefixes;
  cacheEpoch += 1;
  const touched = new Set<string>();

  for (const key of [...inFlight.keys()]) {
    if (match.ownDomainPrefixes.some((p) => matchesCacheKeyPrefix(key, p))) inFlight.delete(key);
  }
  for (const key of [...cacheEntries.keys()]) {
    if (prefixes.some((p) => matchesCacheKeyPrefix(key, p))) {
      cacheEntries.delete(key);
      touched.add(key);
    }
  }
  for (const key of cacheListeners.keys()) {
    if (prefixes.some((p) => matchesCacheKeyPrefix(key, p))) touched.add(key);
  }
  for (const key of touched) notifySuperfishCache(key);

  if (!match.matchedAny) {
    const head = (pathname.split("/").filter(Boolean)[0] ?? "").toLowerCase();
    try {
      const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.NODE_ENV;
      if (env !== "production" && head && !warnedUnmappedHeads.has(head)) {
        warnedUnmappedHeads.add(head);
        console.warn(`[SuperFish cache] 写接口未配置精确失效规则，已执行宽失效：${pathname}`);
      }
    } catch {
      // Diagnostics must never affect cache correctness.
    }
  }
  return prefixes;
}

/** Force every live subscriber of `path` to revalidate (used after in-place mutations). */
export function notifySuperfishCachePath(path: string): void {
  cacheEpoch += 1;
  inFlight.delete(path);
  if (cacheEntries.has(path)) cacheEntries.delete(path);
  notifySuperfishCache(path);
}

// ──────────────────────────────────────────────────────────────────────────────
// Tag-scoped read cache, scope version counters and invalidation bus (v3.0 W2-A)
// ──────────────────────────────────────────────────────────────────────────────

/**
 * Default freshness window for a tag-scoped read (3–5s). A tag cache is a short
 * "cross-page hand-off" cache: it removes repeated first-paint reads while a
 * page is being mounted, but can never hide a just-completed write.
 */
export const SUPERFISH_TAG_CACHE_DEFAULT_TTL_MS = 4_000;

/** Bounded capacity for the tag-scoped read map (long sessions stay bounded). */
export const SUPERFISH_TAG_CACHE_LIMIT = 300;

/** Browser event name dispatched after a successful write invalidation. */
export const SUPERFISH_CACHE_INVALIDATED_EVENT = "sf:cache-invalidated";

/**
 * One tag-scoped cache record. `versions` is the per-tag scope-version snapshot
 * taken when the entry was written: an entry is usable only while every tag's
 * current version still equals the snapshot (in addition to its TTL).
 */
export interface SuperfishTaggedCacheEntry<T> {
  readonly data: T;
  readonly tags: readonly string[];
  readonly fetchedAt: number;
  readonly ttlMs: number;
  readonly versions: readonly number[];
}

export interface SuperfishTaggedReadOptions<T> {
  /** Freshness window for this read; defaults to 4s. 0 disables completed-promise caching. */
  readonly ttlMs?: number;
  /** Extra tags derived from the payload (e.g. each `outcome:<id>` inside a list). */
  readonly extraTags?: (data: T) => readonly string[];
}

export interface SuperfishCacheInvalidatedDetail {
  /** The tags passed to `invalidateTags` (deduplicated, in call order). */
  readonly tags: readonly string[];
  /** Monotonic tag-cache epoch after this invalidation. */
  readonly version: number;
}

export type SuperfishCacheInvalidatedListener = (detail: SuperfishCacheInvalidatedDetail) => void;

const taggedCacheEntries = new Map<string, SuperfishTaggedCacheEntry<unknown>>();

interface TaggedCacheInFlight {
  promise: Promise<unknown>;
  readonly tags: readonly string[];
}

const taggedCacheInFlight = new Map<string, TaggedCacheInFlight>();

/** Per-tag scope versions: every invalidation bumps every matched tag's version. */
const tagVersions = new Map<string, number>();
let tagCacheEpoch = 0;

/** Global tag-cache epoch. Any invalidation advances it. */
export function superfishTagCacheEpoch(): number {
  return tagCacheEpoch;
}

/** Current scope version of one tag (0 before any invalidation). */
export function superfishTagVersion(tag: string): number {
  return tagVersions.get(tag) ?? 0;
}

export function superfishTaggedCacheSize(): number {
  return taggedCacheEntries.size;
}

export function superfishTaggedCacheKeys(): readonly string[] {
  return [...taggedCacheEntries.keys()];
}

export function peekSuperfishTaggedCache<T>(key: string): SuperfishTaggedCacheEntry<T> | undefined {
  return taggedCacheEntries.get(key) as SuperfishTaggedCacheEntry<T> | undefined;
}

function isTaggedEntryUsable(entry: SuperfishTaggedCacheEntry<unknown>): boolean {
  if (Date.now() - entry.fetchedAt > entry.ttlMs) return false;
  for (let i = 0; i < entry.tags.length; i += 1) {
    if ((tagVersions.get(entry.tags[i]) ?? 0) !== entry.versions[i]) return false;
  }
  return true;
}

/** Whether `key` currently holds an unexpired, un-invalidated tag-cache entry. */
export function isSuperfishTaggedCacheFresh(key: string): boolean {
  const entry = taggedCacheEntries.get(key);
  return entry !== undefined && isTaggedEntryUsable(entry);
}

export function writeSuperfishTaggedCache<T>(
  key: string,
  data: T,
  tags: readonly string[],
  ttlMs: number = SUPERFISH_TAG_CACHE_DEFAULT_TTL_MS,
): SuperfishTaggedCacheEntry<T> {
  const cleanTags = [...new Set(tags.filter((tag) => typeof tag === "string" && tag.length > 0))];
  const entry: SuperfishTaggedCacheEntry<T> = {
    data,
    tags: cleanTags,
    fetchedAt: Date.now(),
    ttlMs: Math.max(0, ttlMs),
    versions: cleanTags.map((tag) => tagVersions.get(tag) ?? 0),
  };
  if (taggedCacheEntries.has(key)) taggedCacheEntries.delete(key);
  taggedCacheEntries.set(key, entry as SuperfishTaggedCacheEntry<unknown>);
  while (taggedCacheEntries.size > SUPERFISH_TAG_CACHE_LIMIT) {
    const oldest = taggedCacheEntries.keys().next();
    if (oldest.done === true) break;
    taggedCacheEntries.delete(oldest.value);
  }
  return entry;
}

/**
 * Read-through tag cache with in-flight de-duplication:
 *  - a fresh entry (within TTL and all scope versions unchanged) answers synchronously;
 *  - a same-key promise already in flight is shared (one fetch for N callers);
 *  - a loader failure always removes its in-flight record so a retry can fetch;
 *  - nothing is written when an invalidation happened while the loader was pending.
 */
export function readSuperfishTaggedCache<T>(
  key: string,
  tags: readonly string[],
  loader: () => Promise<T>,
  options: SuperfishTaggedReadOptions<T> = {},
): Promise<T> {
  const existing = taggedCacheEntries.get(key) as SuperfishTaggedCacheEntry<T> | undefined;
  if (existing) {
    if (isTaggedEntryUsable(existing)) return Promise.resolve(existing.data);
    taggedCacheEntries.delete(key);
  }
  const pending = taggedCacheInFlight.get(key);
  if (pending) return pending.promise as Promise<T>;

  const ttlMs = options.ttlMs ?? SUPERFISH_TAG_CACHE_DEFAULT_TTL_MS;
  const startedAtEpoch = tagCacheEpoch;
  const record: TaggedCacheInFlight = { promise: Promise.resolve(), tags: [...tags] };
  const promise = Promise.resolve()
    .then(loader)
    .then((data) => {
      if (tagCacheEpoch === startedAtEpoch) {
        const extra = options.extraTags ? options.extraTags(data) : [];
        writeSuperfishTaggedCache(key, data, [...new Set([...tags, ...extra])], ttlMs);
      }
      return data;
    })
    .finally(() => {
      if (taggedCacheInFlight.get(key) === record) taggedCacheInFlight.delete(key);
    });
  record.promise = promise;
  taggedCacheInFlight.set(key, record);
  return promise;
}

/** Drop one exact tag-cache key (and its in-flight read) to force the next read to fetch. */
export function refreshSuperfishTaggedCache(key: string): boolean {
  const had = taggedCacheEntries.delete(key);
  const hadFlight = taggedCacheInFlight.delete(key);
  if (had || hadFlight) tagCacheEpoch += 1;
  return had || hadFlight;
}

export function clearSuperfishTagCache(): void {
  taggedCacheEntries.clear();
  taggedCacheInFlight.clear();
  tagVersions.clear();
  tagCacheEpoch += 1;
}

const cacheInvalidatedListeners = new Set<SuperfishCacheInvalidatedListener>();

/**
 * Subscribe to every tag invalidation. Returns an unsubscribe function.
 * Works in SSR/Node (module-level listener set) and also receives the browser
 * custom event `sf:cache-invalidated` (detail: { tags, version }).
 */
export function onCacheInvalidated(listener: SuperfishCacheInvalidatedListener): () => void {
  cacheInvalidatedListeners.add(listener);
  return () => {
    cacheInvalidatedListeners.delete(listener);
  };
}

function emitCacheInvalidated(tags: readonly string[]): void {
  const detail: SuperfishCacheInvalidatedDetail = Object.freeze({ tags: [...tags], version: tagCacheEpoch });
  for (const listener of [...cacheInvalidatedListeners]) {
    try {
      listener(detail);
    } catch {
      // A subscriber must never break the invalidation fan-out.
    }
  }
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    try {
      window.dispatchEvent(new CustomEvent<SuperfishCacheInvalidatedDetail>(SUPERFISH_CACHE_INVALIDATED_EVENT, { detail }));
    } catch {
      // Browser event delivery is best-effort; the module listener set still fired.
    }
  }
}

function escapeTagPattern(pattern: string): string {
  return pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\\*/g, ".*");
}

function tagMatchesPattern(tag: string, pattern: RegExp): boolean {
  pattern.lastIndex = 0;
  return pattern.test(tag);
}

/**
 * Invalidate tag-scoped read cache entries (exact tag or `*` wildcard such as
 * `project:p1:*`), bump each matched scope version, and broadcast the
 * invalidation to all subscribers / the browser custom event.
 */
export function invalidateTags(tags: string | readonly string[]): readonly string[] {
  const raw = typeof tags === "string" ? [tags] : tags;
  const patterns: string[] = [];
  for (const item of raw) {
    const p = String(item ?? "").trim();
    if (p && !patterns.includes(p)) patterns.push(p);
  }
  if (patterns.length === 0) return [];

  // Exact tag OR descendant prefix (`project:p1` also clears `project:p1:*`).
  const matchers = patterns.map(
    (p) => new RegExp(`^${escapeTagPattern(p)}${p.includes("*") ? "" : "(?::.*)?"}$`),
  );
  const touched = new Set<string>();

  for (const tag of tagVersions.keys()) {
    if (matchers.some((m) => tagMatchesPattern(tag, m))) touched.add(tag);
  }
  for (const [key, entry] of [...taggedCacheEntries]) {
    if (entry.tags.some((tag) => matchers.some((m) => tagMatchesPattern(tag, m)))) {
      for (const tag of entry.tags) touched.add(tag);
      taggedCacheEntries.delete(key);
    }
  }
  for (const [key, record] of [...taggedCacheInFlight]) {
    if (record.tags.some((tag) => matchers.some((m) => tagMatchesPattern(tag, m)))) {
      for (const tag of record.tags) touched.add(tag);
      taggedCacheInFlight.delete(key);
    }
  }
  for (const p of patterns) {
    if (!p.includes("*")) touched.add(p);
  }
  for (const tag of touched) tagVersions.set(tag, (tagVersions.get(tag) ?? 0) + 1);
  tagCacheEpoch += 1;
  emitCacheInvalidated(patterns);
  return [...touched];
}

/** Prefix convenience: invalidate every tag starting with `prefix`. */
export function invalidateTagPrefix(prefix: string): readonly string[] {
  const p = String(prefix ?? "").trim();
  if (!p) return [];
  return invalidateTags(p.endsWith("*") ? p : `${p}*`);
}
