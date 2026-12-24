/**
 * Phase 0 v1 frozen contract — Unified Truth (WP2 owner: `contract-truth.ts`).
 *
 * Sources (single source of truth):
 * - `01` §2.1–2.4: `truth_objects` / `truth_versions` / `truth_source_refs` DDL, four-tier
 *   `visibility_scope` model, `ViewerContext` / `TruthQuery` / `TruthHit` interfaces, and the
 *   explicit rule that `owner_only` is invisible even to One Self while `self_and_owner` is
 *   invisible to project partners.
 * - `00` §3.1: three surface spaces (`L-A` DSH contextual micro-surface, `L-B` SuperFish main
 *   panel, `L-C` portable/One Self surface) share the same backend truth read model.
 *
 * Purity: types, `as const` closed sets, string constants and pure functions only.
 */

export const CONTRACT_TRUTH_SCHEMA_VERSION = 1 as const;

/** Four-tier visibility closed set (order matches `truth_objects.visibility_scope` CHECK and `01` §2.3). */
export const TRUTH_VISIBILITY_SCOPES = ["owner_only", "self_and_owner", "scoped", "shared"] as const;
export type VisibilityScope = (typeof TRUTH_VISIBILITY_SCOPES)[number];
export type TruthVisibilityScope = VisibilityScope;

export const TRUTH_KINDS = ["knowledge_doc", "memory", "core_memory", "self_profile"] as const;
export type TruthKind = (typeof TRUTH_KINDS)[number];

export const TRUTH_LIFECYCLES = ["proposed", "active", "superseded", "stale", "forgotten", "trashed"] as const;
export type TruthLifecycle = (typeof TRUTH_LIFECYCLES)[number];

export const TRUTH_SCOPE_KINDS = ["project", "bot", "stream"] as const;
export type TruthScopeKind = (typeof TRUTH_SCOPE_KINDS)[number];

export const TRUTH_SOURCE_REF_KINDS = [
  "corpus_segment",
  "session_event",
  "vault_doc_version",
  "artifact_version",
  "truth_version",
  "file_path",
  "url",
  "conversation_thread",
] as const;
export type TruthSourceRefKind = (typeof TRUTH_SOURCE_REF_KINDS)[number];

export const TRUTH_SOURCE_REF_STATUSES = ["ok", "changed", "missing", "forgotten", "unresolved"] as const;
export type TruthSourceRefStatus = (typeof TRUTH_SOURCE_REF_STATUSES)[number];

/** Three surface spaces sharing one truth read model (`00` §3.1 L-A / L-B / L-C). */
export const TRUTH_SURFACE_SPACES = ["L-A", "L-B", "L-C"] as const;
export type TruthSurfaceSpace = (typeof TRUTH_SURFACE_SPACES)[number];

/** `ViewerContext.viewerKind` closed set from `01` §2.4. */
export const TRUTH_VIEWER_KINDS = ["human_owner", "self", "bot", "external_agent"] as const;
export type TruthViewerKind = (typeof TRUTH_VIEWER_KINDS)[number];

export const TRUTH_API_PREFIX = "/truth" as const;

/** Human-facing labels (`01` §2.3 table column 4, copy-lint safe). */
export const TRUTH_VISIBILITY_LABELS_ZH: Readonly<Record<VisibilityScope, string>> = Object.freeze({
  owner_only: "仅我自己可见",
  self_and_owner: "我与她可见",
  scoped: "指定范围可见",
  shared: "伙伴共享",
});

export interface TruthObjectDto {
  readonly truthId: string;
  readonly kind: TruthKind;
  readonly hostTable: string;
  readonly hostId: string;
  readonly title: string;
  readonly visibilityScope: VisibilityScope;
  readonly scopeKind: TruthScopeKind | null;
  readonly scopeId: string | null;
  readonly currentVersionId: string | null;
  readonly lifecycle: TruthLifecycle;
  readonly staleReasons: readonly TruthStaleReasonDto[];
  readonly createdByKind: string;
  readonly createdById: string;
  readonly humanTouched: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TruthStaleReasonDto {
  readonly code: string;
  readonly ref?: string;
  readonly detail?: string;
}

export interface TruthVersionDto {
  readonly truthVersionId: string;
  readonly truthId: string;
  readonly versionNo: number;
  readonly hostVersionRef: string;
  readonly contentSha256: string;
  readonly bodySnapshot: string | null;
  readonly metadataJson: string;
  readonly visibilityScope: VisibilityScope;
  readonly scopeKind: TruthScopeKind | null;
  readonly scopeId: string | null;
  readonly sourceTainted: boolean;
  readonly supersededByVersionId: string | null;
  readonly createdByKind: string;
  readonly createdById: string;
  readonly humanApprovalRef: string | null;
  readonly createdAt: string;
}

export interface TruthSourceRefDto {
  readonly refId: string;
  readonly truthId: string;
  readonly truthVersionId: string;
  readonly refKind: TruthSourceRefKind;
  readonly refKey: string;
  readonly pinnedSha256: string | null;
  readonly refLabel: string | null;
  readonly weakRef: boolean;
  readonly lastCheckedAt: string | null;
  readonly lastObservedSha256: string | null;
  readonly status: TruthSourceRefStatus;
}

/** Matches `ViewerContext` in `01` §2.4 (kept structurally identical for drop-in use). */
export interface ViewerContextDto {
  readonly viewerKind: TruthViewerKind;
  readonly botId?: string;
  readonly projectIds?: readonly string[];
  readonly streamIds?: readonly string[];
}
export type TruthViewerContext = ViewerContextDto;

/** Matches `TruthQuery` in `01` §2.4. */
export interface TruthQueryDto {
  readonly text?: string;
  readonly kinds?: readonly TruthKind[];
  /** Default false: stale rows never enter injection or ordinary search unless explicitly requested. */
  readonly includeStale?: boolean;
  readonly limit?: number;
  readonly tokenBudgetChars?: number;
}

export interface TruthSourceRefPointerDto {
  readonly refKind: string;
  readonly refKey: string;
  readonly refLabel?: string;
}

/** Matches `TruthHit` in `01` §2.4. */
export interface TruthHitDto {
  readonly truthId: string;
  readonly truthVersionId: string;
  readonly kind: TruthKind;
  readonly title: string;
  readonly text: string;
  readonly visibilityScope: VisibilityScope;
  readonly lifecycle: TruthLifecycle;
  readonly staleReasons: readonly unknown[];
  readonly provenance: {
    readonly hostTable: string;
    readonly hostId: string;
    readonly refs: readonly TruthSourceRefPointerDto[];
  };
}

/** One truth visibility view as rendered in any of the three surface spaces (`L-A`/`L-B`/`L-C`). */
export interface TruthSurfaceVisibilityViewDto {
  readonly truthId: string;
  readonly surfaceSpace: TruthSurfaceSpace;
  readonly visibilityScope: VisibilityScope;
  readonly scopeKind: TruthScopeKind | null;
  readonly scopeId: string | null;
  readonly labelZh: string;
}

function inClosedSet<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

export function isVisibilityScope(value: unknown): value is VisibilityScope {
  return inClosedSet(TRUTH_VISIBILITY_SCOPES, value);
}

export const isTruthVisibilityScope = isVisibilityScope;

export function isTruthKind(value: unknown): value is TruthKind {
  return inClosedSet(TRUTH_KINDS, value);
}

export function isTruthLifecycle(value: unknown): value is TruthLifecycle {
  return inClosedSet(TRUTH_LIFECYCLES, value);
}

export function isTruthScopeKind(value: unknown): value is TruthScopeKind {
  return inClosedSet(TRUTH_SCOPE_KINDS, value);
}

export function isTruthSurfaceSpace(value: unknown): value is TruthSurfaceSpace {
  return inClosedSet(TRUTH_SURFACE_SPACES, value);
}

/**
 * Pure visibility predicate mirroring `buildVisibilityWhereSql(viewer)` (`01` §2.3/§2.4).
 * Fail-closed on malformed scope tuples and non-matching scopes.
 */
export function canViewerReadTruthScope(
  object: Pick<TruthObjectDto, "visibilityScope" | "scopeKind" | "scopeId">,
  viewer: ViewerContextDto,
): boolean {
  if (!isVisibilityScope(object.visibilityScope)) return false;
  const scopeId = typeof object.scopeId === "string" ? object.scopeId.trim() : "";
  const scopeMatches = ((): boolean => {
    if (object.scopeKind === "project") return scopeId.length > 0 && (viewer.projectIds ?? []).includes(scopeId);
    if (object.scopeKind === "stream") return scopeId.length > 0 && (viewer.streamIds ?? []).includes(scopeId);
    if (object.scopeKind === "bot") {
      return scopeId.length > 0 && typeof viewer.botId === "string" && viewer.botId.length > 0 && viewer.botId === scopeId;
    }
    return false;
  })();

  if (object.visibilityScope === "scoped" && (object.scopeKind === null || scopeId.length === 0)) {
    return false;
  }

  switch (viewer.viewerKind) {
    case "human_owner":
      return true;
    case "self":
      if (object.visibilityScope === "owner_only") return false;
      if (object.visibilityScope === "self_and_owner" || object.visibilityScope === "shared") return true;
      return scopeMatches;
    case "bot":
      if (object.visibilityScope === "shared") return true;
      if (object.visibilityScope === "owner_only" || object.visibilityScope === "self_and_owner") return false;
      return scopeMatches;
    case "external_agent":
      if (object.visibilityScope === "owner_only" || object.visibilityScope === "self_and_owner") return false;
      if (object.visibilityScope === "shared") return (viewer.projectIds?.length ?? 0) > 0;
      return scopeMatches;
    default:
      return false;
  }
}

/** Lifecycle filter rule (`01` §2.4: `active` only unless `includeStale === true`, which adds `stale`). */
export function isTruthLifecycleVisibleInQuery(lifecycle: TruthLifecycle, includeStale = false): boolean {
  if (lifecycle === "active") return true;
  return includeStale && lifecycle === "stale";
}
