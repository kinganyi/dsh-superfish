/**
 * Onboarding guide preferences contract (phase 1 foundation).
 *
 * Persisted in the existing `sf_settings_kv` table under the single dedicated key
 * `onboarding_guide_preferences_v1`; no SQL migration and no shared preferences object.
 * All readers normalize old / partial / malformed values back to safe defaults.
 */

export const GUIDE_PREFERENCES_SETTINGS_KEY = "onboarding_guide_preferences_v1";
export const GUIDE_PREFERENCES_SCHEMA_VERSION = 1 as const;
export const GUIDE_PREFERENCE_CURRENT_VERSION = "phase1";
export const GUIDE_PREFERENCES_MAX_HISTORY = 100;

export const GUIDE_TASK_MODULES = ["project", "memory", "corpus"] as const;
export type GuideTaskModule = (typeof GUIDE_TASK_MODULES)[number];

export const GUIDE_TASK_STATUSES = ["running", "paused", "completed", "failed", "stopped"] as const;
export type GuideTaskStatus = (typeof GUIDE_TASK_STATUSES)[number];

export const GUIDE_RESULT_ENTRY_KINDS = [
  "project",
  "memory",
  "vault-doc",
  "library-shelf",
  "analysis",
  "onboarding-run",
  "session",
] as const;
export type GuideResultEntryKind = (typeof GUIDE_RESULT_ENTRY_KINDS)[number];

/** Result entry the UI can navigate to after a guide task finishes. */
export interface GuideTaskResultEntry {
  readonly kind: GuideResultEntryKind;
  readonly label?: string;
  readonly projectKey?: string;
  readonly entryId?: string;
  readonly documentId?: string;
  readonly runId?: string;
  readonly sessionId?: string;
  readonly groupKind?: string;
}

/** Run pointer: which task run is current for a module and where its result lives. */
export interface GuideTaskPointer {
  readonly runId: string;
  readonly module: GuideTaskModule;
  readonly status: GuideTaskStatus;
  readonly updatedAt: string;
  readonly startedAt?: string;
  readonly title?: string;
  readonly resultEntry?: GuideTaskResultEntry | null;
}

export type GuideTaskPointers = Readonly<Record<GuideTaskModule, GuideTaskPointer | null>>;

/** Persisted preferences document (also the shape returned by the GET route). */
export interface GuidePreferencesDoc {
  readonly schema_version: typeof GUIDE_PREFERENCES_SCHEMA_VERSION;
  readonly version: string;
  readonly guide_intro_seen: boolean;
  readonly guide_intro_version: string | null;
  readonly guide_intro_seen_at: string | null;
  readonly card_dismissed: boolean;
  readonly card_dismissed_version: string | null;
  readonly card_dismissed_at: string | null;
  readonly card_completed: boolean;
  readonly card_completed_version: string | null;
  readonly card_completed_at: string | null;
  readonly active_task: GuideTaskPointer | null;
  readonly task_pointers: GuideTaskPointers;
  readonly run_history: readonly GuideTaskPointer[];
  readonly updated_at: string | null;
}

const VERSION_RE = /^[A-Za-z0-9._-]{1,64}$/;
const RUN_ID_RE = /^[A-Za-z0-9._:-]{1,200}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isValidGuideVersion(value: unknown): value is string {
  return typeof value === "string" && VERSION_RE.test(value);
}

export function isValidGuideRunId(value: unknown): value is string {
  return typeof value === "string" && RUN_ID_RE.test(value);
}

export function isGuideTaskModule(value: unknown): value is GuideTaskModule {
  return typeof value === "string" && (GUIDE_TASK_MODULES as readonly string[]).includes(value);
}

export function isGuideTaskStatus(value: unknown): value is GuideTaskStatus {
  return typeof value === "string" && (GUIDE_TASK_STATUSES as readonly string[]).includes(value);
}

export function isGuideResultEntryKind(value: unknown): value is GuideResultEntryKind {
  return typeof value === "string" && (GUIDE_RESULT_ENTRY_KINDS as readonly string[]).includes(value);
}

function cleanString(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return null;
  return trimmed;
}

function cleanTimestamp(value: unknown): string | null {
  const text = cleanString(value, 64);
  if (!text) return null;
  return Number.isFinite(Date.parse(text)) ? text : null;
}

function emptyTaskPointers(): Record<GuideTaskModule, GuideTaskPointer | null> {
  return { project: null, memory: null, corpus: null };
}

/** Safe defaults for an old database with no preference row (or an unreadable shape). */
export function defaultGuidePreferences(): GuidePreferencesDoc {
  return {
    schema_version: GUIDE_PREFERENCES_SCHEMA_VERSION,
    version: GUIDE_PREFERENCE_CURRENT_VERSION,
    guide_intro_seen: false,
    guide_intro_version: null,
    guide_intro_seen_at: null,
    card_dismissed: false,
    card_dismissed_version: null,
    card_dismissed_at: null,
    card_completed: false,
    card_completed_version: null,
    card_completed_at: null,
    active_task: null,
    task_pointers: emptyTaskPointers(),
    run_history: [],
    updated_at: null,
  };
}

function normalizeResultEntry(raw: unknown): GuideTaskResultEntry | null {
  if (!isRecord(raw)) return null;
  if (!isGuideResultEntryKind(raw.kind)) return null;
  const out: Record<string, unknown> = { kind: raw.kind };
  const label = cleanString(raw.label, 200);
  if (label) out.label = label;
  for (const key of ["projectKey", "entryId", "documentId", "runId", "sessionId", "groupKind"] as const) {
    const value = cleanString(raw[key], 512);
    if (value) out[key] = value;
  }
  return out as unknown as GuideTaskResultEntry;
}

/** Validate a caller-supplied result entry; returns null for an explicitly empty/invalid value. */
export function parseResultEntryInput(raw: unknown): GuideTaskResultEntry | null {
  return normalizeResultEntry(raw);
}

/** Normalize one persisted/input run pointer; invalid shapes are dropped (null). */
export function normalizeTaskPointer(raw: unknown): GuideTaskPointer | null {
  if (!isRecord(raw)) return null;
  if (!isValidGuideRunId(raw.runId)) return null;
  if (!isGuideTaskModule(raw.module)) return null;
  if (!isGuideTaskStatus(raw.status)) return null;
  const updatedAt = cleanTimestamp(raw.updatedAt);
  if (!updatedAt) return null;
  const startedAt = cleanTimestamp(raw.startedAt) ?? updatedAt;
  const title = cleanString(raw.title, 200);
  const resultEntry = raw.resultEntry === null || raw.resultEntry === undefined
    ? (raw.resultEntry === null ? null : undefined)
    : normalizeResultEntry(raw.resultEntry);
  const pointer: Record<string, unknown> = {
    runId: raw.runId,
    module: raw.module,
    status: raw.status,
    updatedAt,
    startedAt,
  };
  if (title) pointer.title = title;
  if (resultEntry !== undefined) pointer.resultEntry = resultEntry;
  return pointer as unknown as GuideTaskPointer;
}

function normalizeHistory(raw: unknown): GuideTaskPointer[] {
  if (!Array.isArray(raw)) return [];
  const out: GuideTaskPointer[] = [];
  for (const item of raw) {
    const pointer = normalizeTaskPointer(item);
    if (!pointer) continue;
    const index = out.findIndex((existing) => existing.runId === pointer.runId);
    if (index >= 0) out[index] = pointer;
    else out.push(pointer);
  }
  return out.slice(-GUIDE_PREFERENCES_MAX_HISTORY);
}

/**
 * Normalize a stored setting value. Never throws; null/non-object/malformed input yields
 * the safe defaults so old databases without this key behave exactly like a fresh install.
 */
export function normalizeGuidePreferences(raw: unknown): GuidePreferencesDoc {
  const base = defaultGuidePreferences();
  if (!isRecord(raw)) return base;
  const version = isValidGuideVersion(raw.version) ? raw.version : base.version;
  const taskPointers = emptyTaskPointers();
  const sourcePointers = isRecord(raw.task_pointers) ? raw.task_pointers : {};
  for (const module of GUIDE_TASK_MODULES) {
    const pointer = normalizeTaskPointer(sourcePointers[module]);
    taskPointers[module] = pointer && pointer.module === module ? pointer : null;
  }
  const activeTask = normalizeTaskPointer(raw.active_task);
  return {
    schema_version: GUIDE_PREFERENCES_SCHEMA_VERSION,
    version,
    guide_intro_seen: raw.guide_intro_seen === true,
    guide_intro_version: cleanString(raw.guide_intro_version, 64),
    guide_intro_seen_at: cleanTimestamp(raw.guide_intro_seen_at),
    card_dismissed: raw.card_dismissed === true,
    card_dismissed_version: cleanString(raw.card_dismissed_version, 64),
    card_dismissed_at: cleanTimestamp(raw.card_dismissed_at),
    card_completed: raw.card_completed === true,
    card_completed_version: cleanString(raw.card_completed_version, 64),
    card_completed_at: cleanTimestamp(raw.card_completed_at),
    active_task: activeTask,
    task_pointers: taskPointers,
    run_history: normalizeHistory(raw.run_history),
    updated_at: cleanTimestamp(raw.updated_at),
  };
}

/** True when the first-run intro/card was dismissed or completed for this exact version. */
export function isGuideCardHiddenForVersion(doc: GuidePreferencesDoc, version: string): boolean {
  return (
    (doc.card_dismissed && doc.card_dismissed_version === version)
    || (doc.card_completed && doc.card_completed_version === version)
    || (doc.guide_intro_seen && doc.guide_intro_version === version)
  );
}

export type GuideCardAction = "dismiss" | "complete";
