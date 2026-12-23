/**
 * Browser-safe whitelist view of the owner-only change ledger page
 * (`GET /superfish/api/companion/changes`).
 *
 * This module is pure and dependency-free so the browser bundle can use it without importing
 * the server-only ledger service (which reaches Node crypto through redaction). It never trusts
 * the wire payload: every field is rebuilt from an allow-list, free text is flattened, stripped
 * of unsafe display characters and capped again on the client, malformed entries are dropped, a
 * malformed page becomes an empty list, and server order is preserved (no client re-sorting).
 *
 * `openIntent` is carried only as an inert whitelisted value for callers that may need it later;
 * the Home attention center never activates, navigates to or executes it.
 */

export const COMPANION_CHANGE_VIEW_SOURCES = Object.freeze([
  "memory_suggestion",
  "session_alert",
  "attention",
] as const);

export type CompanionChangeViewSource = (typeof COMPANION_CHANGE_VIEW_SOURCES)[number];

export const COMPANION_CHANGE_VIEW_PRIORITIES = Object.freeze([
  "urgent",
  "high",
  "normal",
  "low",
] as const);

export type CompanionChangeViewPriority = (typeof COMPANION_CHANGE_VIEW_PRIORITIES)[number];

export type CompanionChangeViewOpenIntent =
  | { readonly kind: "open_thread"; readonly threadId: string }
  | { readonly kind: "open_session"; readonly hostSessionId: string };

/** Whitelist DTO reconstructed on the browser side. Render every string as plain text. */
export interface CompanionChangeView {
  readonly changeId: string;
  readonly source: CompanionChangeViewSource;
  readonly sourceId: string;
  readonly kind: string;
  readonly title: string;
  readonly summary?: string;
  readonly priority: CompanionChangeViewPriority;
  readonly decisionRequired: boolean;
  readonly visibility: "owner";
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revision: string | number;
  readonly openIntent?: CompanionChangeViewOpenIntent;
}

export const COMPANION_CHANGE_VIEW_TITLE_MAX_CHARS = 160;
export const COMPANION_CHANGE_VIEW_SUMMARY_MAX_CHARS = 240;
export const MAX_COMPANION_CHANGE_VIEWS = 100;

const MAX_SCANNED_CHANGE_ITEMS = 500;
const MAX_CHANGE_ID_CHARS = 160;
const MAX_SOURCE_ID_CHARS = 512;
const MAX_KIND_CHARS = 160;
const MAX_REVISION_TEXT_CHARS = 128;
const COMPANION_THREAD_ID_FORMAT = /^ct_[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const SAFE_HOST_SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,256}$/;

/** C0/C1 controls, line/paragraph separators, bidi controls, zero-width joins and BOM. */
const UNSAFE_DISPLAY_CHARS =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read one own/known field while tolerating hostile getters; never forwards whole objects. */
function readField(source: Record<string, unknown>, key: string): unknown {
  try {
    return source[key];
  } catch {
    return undefined;
  }
}

function isOneOf<T extends string>(values: readonly T[], candidate: unknown): candidate is T {
  return typeof candidate === "string" && (values as readonly string[]).includes(candidate);
}

/**
 * Flatten to one display line: well-formed Unicode, unsafe invisible/control characters become
 * spaces, whitespace collapses and trims. Length capping happens separately by code point.
 */
function cleanDisplayText(value: string): string {
  const wellFormed = typeof value.toWellFormed === "function" ? value.toWellFormed() : value;
  return wellFormed.replace(UNSAFE_DISPLAY_CHARS, " ").replace(/\s+/g, " ").trim();
}

/** Cap by Unicode code points; truncation appends one ellipsis and never splits a pair. */
function truncateCodePoints(value: string, maxChars: number): string {
  const chars = Array.from(value);
  if (chars.length <= maxChars) return value;
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join("")}…`;
}

function normalizeIsoTime(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return undefined;
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function normalizeOpenIntent(value: unknown): CompanionChangeViewOpenIntent | undefined {
  if (!isRecord(value)) return undefined;
  const kind = readField(value, "kind");
  if (kind === "open_thread") {
    const threadId = readField(value, "threadId");
    if (
      typeof threadId === "string"
      && threadId.length > 0
      && threadId.length <= 128
      && COMPANION_THREAD_ID_FORMAT.test(threadId)
    ) {
      return Object.freeze({ kind: "open_thread", threadId });
    }
    return undefined;
  }
  if (kind === "open_session") {
    const hostSessionId = readField(value, "hostSessionId");
    if (typeof hostSessionId === "string" && SAFE_HOST_SESSION_ID_RE.test(hostSessionId)) {
      return Object.freeze({ kind: "open_session", hostSessionId });
    }
  }
  return undefined;
}

function normalizeRevision(value: unknown): string | number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (
    typeof value === "string"
    && value.length > 0
    && value.length <= MAX_REVISION_TEXT_CHARS
    && !/[\u0000-\u001f\u007f-\u009f]/.test(value)
  ) return value;
  return undefined;
}

function normalizeOneChange(raw: unknown): CompanionChangeView | undefined {
  if (!isRecord(raw)) return undefined;

  const changeId = readField(raw, "changeId");
  if (typeof changeId !== "string" || changeId.length === 0 || changeId.length > MAX_CHANGE_ID_CHARS) {
    return undefined;
  }

  const source = readField(raw, "source");
  if (!isOneOf(COMPANION_CHANGE_VIEW_SOURCES, source)) return undefined;

  const sourceId = readField(raw, "sourceId");
  if (typeof sourceId !== "string" || sourceId.length === 0 || sourceId.length > MAX_SOURCE_ID_CHARS) {
    return undefined;
  }

  const kind = readField(raw, "kind");
  if (
    typeof kind !== "string"
    || kind.length === 0
    || kind.length > MAX_KIND_CHARS
    || /[\u0000-\u001f\u007f-\u009f]/.test(kind)
  ) return undefined;

  const rawTitle = readField(raw, "title");
  if (typeof rawTitle !== "string") return undefined;
  const title = truncateCodePoints(cleanDisplayText(rawTitle), COMPANION_CHANGE_VIEW_TITLE_MAX_CHARS);
  if (title.length === 0) return undefined;

  let summary: string | undefined;
  const rawSummary = readField(raw, "summary");
  if (rawSummary !== undefined && rawSummary !== null) {
    if (typeof rawSummary !== "string") return undefined;
    const cleaned = truncateCodePoints(
      cleanDisplayText(rawSummary),
      COMPANION_CHANGE_VIEW_SUMMARY_MAX_CHARS,
    );
    if (cleaned.length > 0) summary = cleaned;
  }

  const priority = readField(raw, "priority");
  if (!isOneOf(COMPANION_CHANGE_VIEW_PRIORITIES, priority)) return undefined;

  const decisionRequired = readField(raw, "decisionRequired");
  if (typeof decisionRequired !== "boolean") return undefined;

  // The Home panel is owner-only: any other visibility is rejected client-side as well.
  const visibility = readField(raw, "visibility");
  if (visibility !== "owner") return undefined;

  const createdAt = normalizeIsoTime(readField(raw, "createdAt"));
  if (createdAt === undefined) return undefined;
  const updatedAt = normalizeIsoTime(readField(raw, "updatedAt"));
  if (updatedAt === undefined) return undefined;

  const revision = normalizeRevision(readField(raw, "revision"));
  if (revision === undefined) return undefined;

  const openIntent = normalizeOpenIntent(readField(raw, "openIntent"));

  return Object.freeze({
    changeId,
    source,
    sourceId,
    kind,
    title,
    ...(summary !== undefined ? { summary } : {}),
    priority,
    decisionRequired,
    visibility: "owner" as const,
    createdAt,
    updatedAt,
    revision,
    ...(openIntent !== undefined ? { openIntent } : {}),
  });
}

/**
 * Rebuild a whitelisted array field by field from untrusted input. Unknown fields are never
 * copied; malformed items and duplicate changeIds are dropped; order is preserved. Output is
 * capped at 100 entries (the server's maximum page size).
 */
export function normalizeCompanionChangeViews(raw: unknown): readonly CompanionChangeView[] {
  if (!Array.isArray(raw)) return Object.freeze([]);
  const out: CompanionChangeView[] = [];
  const seen = new Set<string>();
  const scanned = Math.min(raw.length, MAX_SCANNED_CHANGE_ITEMS);
  for (let index = 0; index < scanned && out.length < MAX_COMPANION_CHANGE_VIEWS; index += 1) {
    let candidate: unknown;
    try {
      candidate = raw[index];
    } catch {
      continue;
    }
    try {
      const view = normalizeOneChange(candidate);
      if (view === undefined || seen.has(view.changeId)) continue;
      seen.add(view.changeId);
      out.push(view);
    } catch {
      // Hostile getters or exotic objects drop only that entry.
    }
  }
  return Object.freeze(out);
}

/**
 * Normalize a whole ledger page envelope. A malformed page (non-object or missing `changes`
 * array) fails safe to an empty list; the server's other page metadata is not needed here.
 */
export function normalizeCompanionChangePage(raw: unknown): readonly CompanionChangeView[] {
  if (!isRecord(raw)) return Object.freeze([]);
  const changes = readField(raw, "changes");
  if (!Array.isArray(changes)) return Object.freeze([]);
  return normalizeCompanionChangeViews(changes);
}

/**
 * Only `source === "attention"` and `visibility === "owner"` entries belong in the Home
 * "其他待处理提醒" section; memory suggestions and session alerts already have dedicated areas.
 * The input order (server order) is kept exactly; there is no client sorting.
 */
export function filterAttentionChangeViews(
  changes: readonly CompanionChangeView[],
): readonly CompanionChangeView[] {
  if (!Array.isArray(changes)) return Object.freeze([]);
  const out: CompanionChangeView[] = [];
  for (const change of changes) {
    if (change === null || typeof change !== "object") continue;
    if (change.source !== "attention" || change.visibility !== "owner") continue;
    out.push(change);
  }
  return Object.freeze(out);
}
