/**
 * Phase 0 v1 frozen contract — Route Prefix -> Cache Invalidation Map (WP9 owner file).
 *
 * Source: `03-宿主槽位与前端工程设计.md` §6.2 (lines 305–336):
 * 1. First-segment domain mapping table (all 16 rows, every listed route prefix expanded into
 *    `ROUTE_PREFIX_CACHE_MAP` and mirrored in ordered `ROUTE_CACHE_RULES`).
 * 2. Cross-domain extra invalidation unions (`deliveries`/`artifacts` add `/artifacts`;
 *    `key-results`/`proposals` add `/projects`; model/config edits under `/companion` or `/one-self`
 *    add `/settings`).
 * 3. Unknown write-path fallback `['/overview', '/projects', '/sessions', '/bots', '/one-self']`
 *    plus dev warning flag (`isKnownRoutePrefixForCache` lets WP9 warn and still fall back).
 * 4. Credential/privacy hard blacklist (`NEVER_CACHE_PATTERNS`) — never cache or persist matching reads.
 *
 * Pure contract module: zero `node:*` / React / backend imports. Consumed by `src/client/cache.ts`
 * (WP9) without circular dependencies.
 */

export const ROUTES_CACHE_MAP_SCHEMA_VERSION = 1 as const;
export const CONTRACT_CACHE_MAP_SCHEMA_VERSION = ROUTES_CACHE_MAP_SCHEMA_VERSION;

export const SUPERFISH_API_MOUNT_PREFIX = "/superfish/api" as const;

export interface RouteCacheRuleDto {
  /** Path prefixes (normalized to start with `/`) whose successful non-GET writes match this rule. */
  readonly pathPrefixes: readonly string[];
  /** SWR cache key prefixes to invalidate (e.g. `"/projects"` matches `"/projects"` and `"/projects?..."`). */
  readonly invalidate: readonly string[];
}

/** The 16 rows of `03` §6.2 table (1) in document order. */
export const ROUTE_CACHE_RULES: readonly RouteCacheRuleDto[] = Object.freeze([
  Object.freeze({
    pathPrefixes: Object.freeze(["/projects"]),
    invalidate: Object.freeze(["/projects", "/overview", "/sessions", "/bots", "/artifacts", "/one-self"]),
  }),
  Object.freeze({
    pathPrefixes: Object.freeze(["/artifacts", "/artifact-versions", "/annotations", "/materials"]),
    invalidate: Object.freeze(["/artifacts", "/projects", "/overview", "/one-self", "/delivery"]),
  }),
  Object.freeze({
    pathPrefixes: Object.freeze(["/memberships", "/agent-seats"]),
    invalidate: Object.freeze(["/projects", "/bots", "/sessions", "/overview", "/avatars", "/orchestration"]),
  }),
  Object.freeze({
    pathPrefixes: Object.freeze(["/bots", "/functions"]),
    invalidate: Object.freeze(["/bots", "/functions", "/skills", "/projects", "/overview"]),
  }),
  Object.freeze({
    pathPrefixes: Object.freeze(["/sessions", "/forward"]),
    invalidate: Object.freeze(["/sessions", "/projects", "/overview", "/steering"]),
  }),
  Object.freeze({
    pathPrefixes: Object.freeze(["/steering", "/rooms", "/room-messages"]),
    invalidate: Object.freeze(["/steering", "/projects", "/overview", "/inbox", "/tickets"]),
  }),
  Object.freeze({
    pathPrefixes: Object.freeze(["/vault", "/knowledge"]),
    invalidate: Object.freeze(["/vault", "/graph", "/truth", "/search", "/overview", "/library-study"]),
  }),
  Object.freeze({
    pathPrefixes: Object.freeze(["/memories", "/evolution"]),
    invalidate: Object.freeze(["/memory", "/memories", "/evolution", "/graph", "/truth", "/one-self", "/overview"]),
  }),
  Object.freeze({
    pathPrefixes: Object.freeze(["/truth"]),
    invalidate: Object.freeze(["/truth", "/memory", "/vault", "/graph", "/overview", "/one-self"]),
  }),
  Object.freeze({
    pathPrefixes: Object.freeze(["/credentials", "/library"]),
    invalidate: Object.freeze(["/library", "/projects", "/overview"]),
  }),
  Object.freeze({
    pathPrefixes: Object.freeze(["/capabilities", "/policies", "/approvals"]),
    invalidate: Object.freeze(["/capabilities", "/policies", "/inbox", "/tickets", "/one-self", "/overview", "/settings"]),
  }),
  Object.freeze({
    pathPrefixes: Object.freeze(["/onboarding", "/kb-ingest"]),
    invalidate: Object.freeze(["/onboarding", "/projects", "/streams", "/bots", "/sessions", "/vault", "/memory", "/overview", "/evolution"]),
  }),
  Object.freeze({
    pathPrefixes: Object.freeze(["/placements", "/orchestration", "/exec"]),
    invalidate: Object.freeze(["/orchestration", "/placements", "/sessions", "/projects", "/overview", "/runtime-options"]),
  }),
  Object.freeze({
    pathPrefixes: Object.freeze(["/backups", "/storage"]),
    invalidate: Object.freeze(["/storage", "/backups", "/settings", "/overview"]),
  }),
  Object.freeze({
    pathPrefixes: Object.freeze(["/companion", "/one-self"]),
    invalidate: Object.freeze(["/companion", "/one-self", "/overview"]),
  }),
  Object.freeze({
    pathPrefixes: Object.freeze(["/settings"]),
    invalidate: Object.freeze(["/settings", "/overview", "/prefs"]),
  }),
]);

function buildPrefixMap(): Record<string, readonly string[]> {
  const out: Record<string, readonly string[]> = {};
  for (const rule of ROUTE_CACHE_RULES) {
    for (const prefix of rule.pathPrefixes) {
      out[prefix] = rule.invalidate;
    }
  }
  return Object.freeze(out);
}

/** Pure frozen Record mapping every concrete first-segment route prefix (`"/projects"` etc.) to its invalidation list. */
export const ROUTE_PREFIX_CACHE_MAP: Readonly<Record<string, readonly string[]>> = buildPrefixMap();

/** Same data as a frozen `ReadonlyMap` for callers preferring Map lookups. */
export const ROUTE_PREFIX_CACHE_LOOKUP: ReadonlyMap<string, readonly string[]> = new Map(
  Object.entries(ROUTE_PREFIX_CACHE_MAP),
);

/** Fallback invalidation set for unknown write paths (`03` §6.2 (3) exact 5 keys). */
export const UNKNOWN_ROUTE_INVALIDATION_FALLBACK: readonly string[] = Object.freeze([
  "/overview",
  "/projects",
  "/sessions",
  "/bots",
  "/one-self",
]);

/** Credential/privacy patterns that must NEVER enter SWR or persistent storage (`03` §6.2 (3)). */
export const NEVER_CACHE_PATTERNS: readonly RegExp[] = Object.freeze([
  /\/library\/reveal\b/,
  /\/credentials?\/.*\/reveal/,
  /\/credential[s]?\//i,
]);

function dedupePreserveOrder(items: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return Object.freeze(out);
}

/**
 * Normalize an API request path for cache rule matching:
 * - converts backslashes, strips hash and query string;
 * - strips optional `/superfish/api` mount prefix so both `/superfish/api/projects/x` and `/projects/x` work;
 * - guarantees leading `/` (root returns `"/"`).
 */
export function normalizeRouteCachePath(path: string): string {
  if (typeof path !== "string") return "/";
  let p = path.replace(/\\/g, "/");
  const hashIdx = p.indexOf("#");
  if (hashIdx >= 0) p = p.slice(0, hashIdx);
  const qIdx = p.indexOf("?");
  if (qIdx >= 0) p = p.slice(0, qIdx);
  if (!p.startsWith("/")) p = `/${p}`;
  if (p === SUPERFISH_API_MOUNT_PREFIX) return "/";
  if (p.startsWith(`${SUPERFISH_API_MOUNT_PREFIX}/`)) {
    p = p.slice(SUPERFISH_API_MOUNT_PREFIX.length);
  }
  return p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p;
}

/** First path segment prefixed with `/` (e.g. `"/projects"`), or `""` for root. */
export function firstRouteSegment(path: string): string {
  const pathname = normalizeRouteCachePath(path);
  const head = pathname.split("/").filter(Boolean)[0] ?? "";
  return head.length > 0 ? `/${head}` : "";
}

/** True when the mutation path's first segment is covered by `ROUTE_PREFIX_CACHE_MAP`. */
export function isKnownRoutePrefixForCache(path: string): boolean {
  const seg = firstRouteSegment(path);
  return seg.length > 0 && Object.prototype.hasOwnProperty.call(ROUTE_PREFIX_CACHE_MAP, seg);
}

/** True if path matches any credential/privacy never-cache pattern (`03` §6.2 (3)). */
export function isNeverCachePath(path: string): boolean {
  const p = typeof path === "string" ? path : "";
  return NEVER_CACHE_PATTERNS.some((re) => re.test(p));
}

/**
 * Resolve cache invalidation prefixes for a successful non-GET mutation path (`03` §6.2):
 * - base rule by first segment + cross-domain extras (`deliveries`/`artifacts` -> `/artifacts`,
 *   `key-results`/`proposals` -> `/projects`, model/config under `/companion` or `/one-self` -> `/settings`);
 * - unknown first segment: if cross-domain extras exist return dedupe(extras + fallback), else the
 *   exact 5-key `UNKNOWN_ROUTE_INVALIDATION_FALLBACK`.
 */
export function resolveRouteCacheInvalidationPrefixes(path: string): readonly string[] {
  const pathname = normalizeRouteCachePath(path);
  const seg = firstRouteSegment(pathname);
  const base = seg.length > 0 && Object.prototype.hasOwnProperty.call(ROUTE_PREFIX_CACHE_MAP, seg)
    ? ROUTE_PREFIX_CACHE_MAP[seg]
    : null;

  const extras: string[] = [];
  if (pathname.includes("/deliveries") || pathname.includes("/artifacts")) {
    extras.push("/artifacts");
  }
  if (pathname.includes("/key-results") || pathname.includes("/proposals")) {
    extras.push("/projects");
  }
  if (
    (seg === "/companion" || seg === "/one-self") &&
    (pathname.includes("/model") || pathname.includes("/config") || pathname.includes("/settings"))
  ) {
    extras.push("/settings");
  }

  if (base !== null) {
    return dedupePreserveOrder([...base, ...extras]);
  }
  if (extras.length > 0) {
    return dedupePreserveOrder([...extras, ...UNKNOWN_ROUTE_INVALIDATION_FALLBACK]);
  }
  return UNKNOWN_ROUTE_INVALIDATION_FALLBACK;
}

/**
 * Segment-aware cache key prefix match identical to `src/client/cache.ts` `keyMatchesPrefix`:
 * `key === prefix || key.startsWith(prefix + '?') || key.startsWith(prefix + '/')`.
 */
export function isCacheKeyMatchedByPrefix(cacheKey: string, prefix: string): boolean {
  if (typeof cacheKey !== "string" || typeof prefix !== "string" || prefix.length === 0) return false;
  return cacheKey === prefix || cacheKey.startsWith(`${prefix}?`) || cacheKey.startsWith(`${prefix}/`);
}

/** True if `cacheKey` should be dropped after a successful mutation to `mutationPath`. */
export function shouldInvalidateCacheKeyForMutation(cacheKey: string, mutationPath: string): boolean {
  const prefixes = resolveRouteCacheInvalidationPrefixes(mutationPath);
  return prefixes.some((prefix) => isCacheKeyMatchedByPrefix(cacheKey, prefix));
}
