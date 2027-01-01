/**
 * Phase 0 v1 frozen contract — Artifact Ledger, Snapshots & Deliverable Coordinates (WP5).
 *
 * Sources:
 * - `02` D1.2 `sf_artifacts` / `sf_artifact_versions` / `sf_artifact_annotations` / `sf_project_materials`
 *   DDL CHECK closed sets, and D1.4 API request bodies and cache domains.
 * - HF-PRESENTURL-1 (`HF-前端与交付契约核实报告.md` §3):
 *   - Official `presentedFileUrl` format is document-relative `api/present.open?sessionId=...&seq=...&index=...`
 *     (`PRESENT_OPEN_ROUTE = "api/present.open"`, no leading slash; `URLSearchParams` encoding).
 *     Change-review route is `api/changes.open?...` (`CHANGES_OPEN_ROUTE`) — never mix the two.
 *   - Official package exports NO public actionUrl parser; pure parsing uses WHATWG
 *     `new URL(raw, base).searchParams` (auto-decodes `%2F` and `+`) + `/^\d+$/` safe-integer check.
 *   - Coordinates never prove a disk path: backend must re-read `sessionQuery.readEvent(sessionId, seq)`
 *     -> `files[index]` -> `workspaceFiles.stat(scope, file.path)` and verify host path mapping.
 *   - `actionUrl` carries no token; official open routes only serve owner Peers.
 *
 * Purity: zero `node:*` / `@deepseek-ai/*` imports; WHATWG `URL` / `URLSearchParams` are standard globals.
 */

export const CONTRACT_ARTIFACTS_SCHEMA_VERSION = 1 as const;

/** `sf_artifacts.artifact_kind` CHECK closed set (`02` D1.2 line 80 order, 12 values). */
export const ARTIFACT_KINDS = [
  "markdown",
  "text",
  "code",
  "image",
  "video",
  "audio",
  "pdf",
  "spreadsheet",
  "document",
  "archive",
  "link",
  "other",
] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

/** `sf_artifacts.origin_kind` CHECK closed set (`02` D1.2 line 84 order, 6 values). */
export const ARTIFACT_ORIGIN_KINDS = [
  "presented",
  "produced",
  "kr_submission",
  "manual",
  "vault_save",
  "external_link",
] as const;
export type ArtifactOriginKind = (typeof ARTIFACT_ORIGIN_KINDS)[number];

/** `sf_artifacts.lifecycle` closed set (`02` D1.2 line 93 CHECK order; `trashed` excluded from default list). */
export const ARTIFACT_LIFECYCLES = ["active", "archived", "trashed"] as const;
export type ArtifactLifecycle = (typeof ARTIFACT_LIFECYCLES)[number];

export const ARTIFACT_VERSION_KINDS = ["path", "link"] as const;
export type ArtifactVersionKind = (typeof ARTIFACT_VERSION_KINDS)[number];

export const ARTIFACT_ANNOTATION_ANCHOR_TYPES = [
  "text_quote",
  "line_range",
  "time_offset",
  "rect_region",
  "table_cell",
  "dom_region",
  "general",
] as const;
export type ArtifactAnnotationAnchorType = (typeof ARTIFACT_ANNOTATION_ANCHOR_TYPES)[number];

export const ARTIFACT_ANNOTATION_STATUSES = ["open", "addressed", "resolved", "archived"] as const;
export type ArtifactAnnotationStatus = (typeof ARTIFACT_ANNOTATION_STATUSES)[number];

export const PROJECT_MATERIAL_KINDS = ["document", "image", "code", "data", "link", "archive", "other"] as const;
export type ProjectMaterialKind = (typeof PROJECT_MATERIAL_KINDS)[number];

export const PROJECT_MATERIAL_REF_KINDS = ["artifact_version", "path", "link", "vault_doc"] as const;
export type ProjectMaterialRefKind = (typeof PROJECT_MATERIAL_REF_KINDS)[number];

export const PROJECT_MATERIAL_SOURCE_KINDS = [
  "auto_presented",
  "auto_produced",
  "auto_attachment",
  "manual_add",
  "promoted_from_library",
  "artifact_linked",
] as const;
export type ProjectMaterialSourceKind = (typeof PROJECT_MATERIAL_SOURCE_KINDS)[number];

export const PROJECT_MATERIAL_LIFECYCLES = ["active", "trashed"] as const;
export type ProjectMaterialLifecycle = (typeof PROJECT_MATERIAL_LIFECYCLES)[number];

export const PRESENT_OPEN_PATH = "/api/present.open" as const;
export const PRESENT_OPEN_ROUTE = "api/present.open" as const;
export const CHANGES_OPEN_PATH = "/api/changes.open" as const;
export const CHANGES_OPEN_ROUTE = "api/changes.open" as const;

export const PRESENTED_ACTIONS = ["open", "reveal"] as const;
export type PresentedAction = (typeof PRESENTED_ACTIONS)[number];

export const DELIVERABLE_REF_KINDS = ["presented", "changed"] as const;
export type DeliverableRefKind = (typeof DELIVERABLE_REF_KINDS)[number];

export const ARTIFACTS_API_PREFIX = "/artifacts" as const;
export const ARTIFACT_VERSIONS_API_PREFIX = "/artifact-versions" as const;

/** Delivery coordinate triple `{ sessionId, seq, index }` (index = original index in event `files`). */
export interface PresentedFileCoordinateDto {
  readonly sessionId: string;
  readonly seq: number;
  readonly index: number;
}

export interface DeliverableRefDto extends PresentedFileCoordinateDto {
  readonly kind: DeliverableRefKind;
}
export type DeliverableRef = DeliverableRefDto;

export interface ArtifactDto {
  readonly artifactId: string;
  readonly projectId: string;
  readonly krId: string | null;
  readonly streamId: string | null;
  readonly title: string;
  readonly artifactKind: ArtifactKind;
  readonly originKind: ArtifactOriginKind;
  readonly originSessionUid: string | null;
  readonly originEventSeq: number | null;
  readonly originMembershipId: string | null;
  readonly currentVersionId: string | null;
  readonly visibilityScope: import("./contract-truth.ts").VisibilityScope;
  readonly lifecycle: ArtifactLifecycle;
  readonly pinned: boolean;
  readonly createdByKind: string;
  readonly createdById: string;
  readonly humanTouched: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ArtifactVersionDto {
  readonly versionId: string;
  readonly artifactId: string;
  readonly versionNo: number;
  readonly kind: ArtifactVersionKind;
  readonly blobSha256: string | null;
  readonly snapshotRelPath: string | null;
  readonly externalUrl: string | null;
  readonly originalAbsPath: string | null;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly originalSha256: string | null;
  readonly sourceNote: string;
  readonly addressedAnnotationIds: readonly string[];
  readonly createdByKind: string;
  readonly createdById: string;
  readonly createdAt: string;
}

export interface ArtifactAnnotationDto {
  readonly annotationId: string;
  readonly artifactId: string;
  readonly versionId: string;
  readonly anchorType: ArtifactAnnotationAnchorType;
  readonly anchorJson: string;
  readonly body: string;
  readonly authorKind: "human" | "bot";
  readonly authorId: string;
  readonly status: ArtifactAnnotationStatus;
  readonly resolvedInVersionId: string | null;
  readonly replyNote: string;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
}

/** `POST /artifacts` request body (`02` D1.4 line 216). */
export interface ArtifactCreateRequestDto {
  readonly projectKey: string;
  readonly title: string;
  readonly kind: ArtifactKind;
  readonly path?: string;
  readonly url?: string;
  readonly text?: string;
  readonly krId?: string;
  readonly streamId?: string;
  readonly note?: string;
  readonly idempotencyKey: string;
}

export interface ArtifactCreateResponseDto {
  readonly artifactId: string;
  readonly versionId: string;
  readonly versionNo: number;
  readonly deduplicated: boolean;
}

/**
 * Request to capture an artifact from an official deliverable `actionUrl`.
 * The client sends ONLY the opaque `actionUrl` (and target project/KR) — never a raw disk path.
 */
export interface ArtifactFromDeliverableRefRequestDto {
  readonly actionUrl: string;
  readonly projectId: string;
  readonly krId?: string | null;
}

/** `POST /artifact-versions/:versionId/edit-source` body (`02` D1.4 line 221). */
export interface ArtifactEditSourceRequestDto {
  readonly baseSha256: string;
  readonly content: string;
}

/** Official `PresentedFile` structural mirror (`tool-present` `types.ts`, HF-PRESENTURL-1 §3.1). */
export interface PresentedEventFileDto {
  readonly path: string;
  readonly description?: string;
}

/** `'deliverables/presented'` event data structural mirror. */
export interface PresentedEventDataDto {
  readonly turn: number;
  readonly callId: string;
  readonly files: readonly PresentedEventFileDto[];
}

/** Narrow structural port for backend authoritative re-read (declared locally, zero host import). */
export interface SessionQueryReadEventPortLike {
  readEvent?(
    request: { readonly sessionId: string; readonly seq: number; readonly before: number; readonly after: number },
    signal?: AbortSignal,
  ): Promise<{ readonly target: { readonly type: string; readonly data?: unknown } }>;
}

export interface WorkspaceFilesStatPortLike {
  scopeOf(sessionId: string, signal?: AbortSignal): Promise<unknown | undefined>;
  stat(scope: unknown, path: string, signal?: AbortSignal): Promise<{ readonly absolutePath: string }>;
}

const COORD_DIGITS_RE = /^\d+$/;

function isNonNegativeSafeInteger(n: number): boolean {
  return Number.isSafeInteger(n) && n >= 0;
}

/**
 * Pure document-relative builder identical to official `presentedFileUrl` (`presented.ts`):
 * returns `api/present.open?sessionId=...&seq=...&index=...` (no leading slash).
 */
export function presentedFileUrl(sessionId: string, seq: number, index: number): string {
  if (typeof sessionId !== "string" || sessionId.length === 0 || !isNonNegativeSafeInteger(seq) || !isNonNegativeSafeInteger(index)) {
    throw new TypeError("presentedFileUrl requires non-empty sessionId and non-negative safe integers seq/index");
  }
  return `${PRESENT_OPEN_ROUTE}?${new URLSearchParams({ sessionId, seq: String(seq), index: String(index) })}`;
}

/** Pure document-relative builder identical to official `changedFileUrl` (`changes.ts`). */
export function changedFileUrl(sessionId: string, seq: number, index: number): string {
  if (typeof sessionId !== "string" || sessionId.length === 0 || !isNonNegativeSafeInteger(seq) || !isNonNegativeSafeInteger(index)) {
    throw new TypeError("changedFileUrl requires non-empty sessionId and non-negative safe integers seq/index");
  }
  return `${CHANGES_OPEN_ROUTE}?${new URLSearchParams({ sessionId, seq: String(seq), index: String(index) })}`;
}

function parseCoordinateParam(value: string | null): number | undefined {
  if (value === null || !COORD_DIGITS_RE.test(value)) return undefined;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : undefined;
}

/**
 * Pure actionUrl parser (`HF-PRESENTURL-1` §3.4 reference implementation):
 * - rejects non-strings, empty, >4096 chars, absolute URLs with scheme or protocol-relative `//`;
 * - accepts document-relative (or mount-prefixed path ending in) `api/present.open` / `api/changes.open`;
 * - decodes `%2F` and `+` via WHATWG `URLSearchParams`;
 * - returns `null` on any malformed coordinate.
 */
export function parseDeliverableActionUrl(raw: unknown): DeliverableRefDto | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 4096) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith("//")) return null;
  let u: URL;
  try {
    u = new URL(raw, "http://dsh.invalid/");
  } catch {
    return null;
  }
  const kind: DeliverableRefKind | null = u.pathname === PRESENT_OPEN_PATH || u.pathname.endsWith(PRESENT_OPEN_PATH)
    ? "presented"
    : u.pathname === CHANGES_OPEN_PATH || u.pathname.endsWith(CHANGES_OPEN_PATH)
      ? "changed"
      : null;
  if (kind === null) return null;
  const sessionId = u.searchParams.get("sessionId");
  const seq = parseCoordinateParam(u.searchParams.get("seq"));
  const index = parseCoordinateParam(u.searchParams.get("index"));
  if (!sessionId || seq === undefined || index === undefined) return null;
  return { kind, sessionId, seq, index };
}

/** Like `parseDeliverableActionUrl` but ONLY accepts `presented` coordinates (never `changes.open`). */
export function parsePresentedFileUrl(raw: unknown): PresentedFileCoordinateDto | null {
  const ref = parseDeliverableActionUrl(raw);
  if (ref === null || ref.kind !== "presented") return null;
  return { sessionId: ref.sessionId, seq: ref.seq, index: ref.index };
}

export function isPresentedEventFile(value: unknown): value is PresentedEventFileDto {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.path === "string" &&
    v.path.trim().length > 0 &&
    (v.description === undefined || typeof v.description === "string")
  );
}

export function isPresentedEventData(value: unknown): value is PresentedEventDataDto {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.turn === "number" &&
    Number.isSafeInteger(v.turn) &&
    v.turn >= 1 &&
    typeof v.callId === "string" &&
    v.callId.length > 0 &&
    Array.isArray(v.files) &&
    v.files.every(isPresentedEventFile)
  );
}

function inClosedSet<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

export function isArtifactLifecycle(value: unknown): value is ArtifactLifecycle {
  return inClosedSet(ARTIFACT_LIFECYCLES, value);
}

export function isArtifactKind(value: unknown): value is ArtifactKind {
  return inClosedSet(ARTIFACT_KINDS, value);
}

export function isArtifactOriginKind(value: unknown): value is ArtifactOriginKind {
  return inClosedSet(ARTIFACT_ORIGIN_KINDS, value);
}

export function isArtifactAnnotationStatus(value: unknown): value is ArtifactAnnotationStatus {
  return inClosedSet(ARTIFACT_ANNOTATION_STATUSES, value);
}

/** Pure validator for `POST /artifacts` body: required fields + at least one payload source present. */
export function isArtifactCreateRequest(value: unknown): value is ArtifactCreateRequestDto {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.projectKey !== "string" || v.projectKey.trim().length === 0) return false;
  if (typeof v.title !== "string" || v.title.trim().length === 0) return false;
  if (!isArtifactKind(v.kind)) return false;
  if (typeof v.idempotencyKey !== "string" || v.idempotencyKey.trim().length === 0) return false;
  const hasSource =
    (typeof v.path === "string" && v.path.trim().length > 0) ||
    (typeof v.url === "string" && v.url.trim().length > 0) ||
    (typeof v.text === "string" && v.text.trim().length > 0);
  if (!hasSource) return false;
  if (v.kind === "link" && !(typeof v.url === "string" && v.url.trim().length > 0)) return false;
  return true;
}
