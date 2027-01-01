/**
 * Client transport + shared helpers for phase-1 onboarding guide preferences.
 *
 * Talks to `/superfish/api/onboarding/guide-preferences*` (the route file lives in
 * `src/host/routes/onboarding-phase1-preferences.ts`). Persistence is the backend settings KV;
 * this module never writes browser-side storage.
 */
import { requestSuperfishJson } from "../../api.ts";

export const GUIDE_PREFERENCE_VERSION = "phase1";
export const GUIDE_OPEN_EVENT = "sf:onboarding-guide-open";
export const GUIDE_INTRO_OPEN_EVENT = "sf:onboarding-first-run-open";
export const DEFAULT_GUIDE_PREFS_API_BASE = "/superfish/api";
export const GUIDE_PREFERENCES_PATH = "/onboarding/guide-preferences";

export const GUIDE_TASK_MODULES = ["project", "memory", "corpus"] as const;
export type GuideTaskModule = (typeof GUIDE_TASK_MODULES)[number];
export const GUIDE_TASK_STATUSES = ["running", "paused", "completed", "failed", "stopped"] as const;
export type GuideTaskStatus = (typeof GUIDE_TASK_STATUSES)[number];
export type GuideResultEntryKind =
  | "project"
  | "memory"
  | "vault-doc"
  | "library-shelf"
  | "analysis"
  | "onboarding-run"
  | "session";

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

export interface GuideTaskPointer {
  readonly runId: string;
  readonly module: GuideTaskModule;
  readonly status: GuideTaskStatus;
  readonly updatedAt: string;
  readonly startedAt?: string;
  readonly title?: string;
  readonly resultEntry?: GuideTaskResultEntry | null;
}

export interface GuideTaskPointerInput {
  readonly runId: string;
  readonly module: GuideTaskModule;
  readonly status: GuideTaskStatus;
  readonly title?: string;
  readonly resultEntry?: GuideTaskResultEntry | null;
  readonly active?: boolean;
}

export type GuideCardAction = "dismiss" | "complete";

export interface GuidePreferencesDoc {
  readonly schema_version: 1;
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
  readonly task_pointers: Readonly<Record<GuideTaskModule, GuideTaskPointer | null>>;
  readonly run_history: readonly GuideTaskPointer[];
  readonly updated_at: string | null;
}

export interface GuidePreferencesPayload {
  readonly preferences: GuidePreferencesDoc;
  readonly currentVersion: string;
}

export type GuidePreferencesApiResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly code: string; readonly message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function textOrNull(value: unknown, maxLength = 512): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return null;
  return trimmed;
}

const RESULT_KINDS: readonly string[] = [
  "project",
  "memory",
  "vault-doc",
  "library-shelf",
  "analysis",
  "onboarding-run",
  "session",
];

function normalizeResultEntry(raw: unknown): GuideTaskResultEntry | null {
  if (!isRecord(raw) || typeof raw.kind !== "string" || !RESULT_KINDS.includes(raw.kind)) return null;
  const out: Record<string, unknown> = { kind: raw.kind };
  for (const key of ["label", "projectKey", "entryId", "documentId", "runId", "sessionId", "groupKind"] as const) {
    const value = textOrNull(raw[key]);
    if (value) out[key] = value;
  }
  return out as unknown as GuideTaskResultEntry;
}

function normalizePointer(raw: unknown): GuideTaskPointer | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.runId !== "string" || !raw.runId.trim()) return null;
  if (typeof raw.module !== "string" || !(GUIDE_TASK_MODULES as readonly string[]).includes(raw.module)) return null;
  if (typeof raw.status !== "string" || !(GUIDE_TASK_STATUSES as readonly string[]).includes(raw.status)) return null;
  if (typeof raw.updatedAt !== "string" || !raw.updatedAt.trim()) return null;
  const title = textOrNull(raw.title, 200);
  const resultEntry = raw.resultEntry === null
    ? null
    : raw.resultEntry === undefined
      ? undefined
      : normalizeResultEntry(raw.resultEntry);
  const pointer: Record<string, unknown> = {
    runId: raw.runId.trim(),
    module: raw.module,
    status: raw.status,
    updatedAt: raw.updatedAt.trim(),
  };
  const startedAt = textOrNull(raw.startedAt, 64);
  if (startedAt) pointer.startedAt = startedAt;
  if (title) pointer.title = title;
  if (resultEntry !== undefined) pointer.resultEntry = resultEntry;
  return pointer as unknown as GuideTaskPointer;
}

export function defaultGuidePreferences(): GuidePreferencesDoc {
  return {
    schema_version: 1,
    version: GUIDE_PREFERENCE_VERSION,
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
    task_pointers: { project: null, memory: null, corpus: null },
    run_history: [],
    updated_at: null,
  };
}

/** Defensive client-side normalization of the backend GET/POST preference payload. */
export function normalizeGuidePreferences(raw: unknown): GuidePreferencesDoc {
  const base = defaultGuidePreferences();
  if (!isRecord(raw)) return base;
  const taskPointers: Record<GuideTaskModule, GuideTaskPointer | null> = {
    project: null,
    memory: null,
    corpus: null,
  };
  if (isRecord(raw.task_pointers)) {
    for (const module of GUIDE_TASK_MODULES) {
      const pointer = normalizePointer(raw.task_pointers[module]);
      taskPointers[module] = pointer && pointer.module === module ? pointer : null;
    }
  }
  const history: GuideTaskPointer[] = [];
  if (Array.isArray(raw.run_history)) {
    for (const item of raw.run_history) {
      const pointer = normalizePointer(item);
      if (pointer) history.push(pointer);
    }
  }
  return {
    schema_version: 1,
    version: textOrNull(raw.version, 64) ?? base.version,
    guide_intro_seen: raw.guide_intro_seen === true,
    guide_intro_version: textOrNull(raw.guide_intro_version, 64),
    guide_intro_seen_at: textOrNull(raw.guide_intro_seen_at, 64),
    card_dismissed: raw.card_dismissed === true,
    card_dismissed_version: textOrNull(raw.card_dismissed_version, 64),
    card_dismissed_at: textOrNull(raw.card_dismissed_at, 64),
    card_completed: raw.card_completed === true,
    card_completed_version: textOrNull(raw.card_completed_version, 64),
    card_completed_at: textOrNull(raw.card_completed_at, 64),
    active_task: normalizePointer(raw.active_task),
    task_pointers: taskPointers,
    run_history: history.slice(-100),
    updated_at: textOrNull(raw.updated_at, 64),
  };
}

/** True when the first-run card was dismissed / completed for this exact version. */
export function isGuideCardHiddenForVersion(doc: GuidePreferencesDoc, version: string): boolean {
  return (
    (doc.card_dismissed && doc.card_dismissed_version === version)
    || (doc.card_completed && doc.card_completed_version === version)
    || (doc.guide_intro_seen && doc.guide_intro_version === version)
  );
}

/** Normalize a caller-provided API base to the `/superfish/api` root (accepts the `/v3` form). */
export function normalizeGuideApiBase(apiBase?: string): string {
  let base = typeof apiBase === "string" ? apiBase.trim() : "";
  if (!base) return DEFAULT_GUIDE_PREFS_API_BASE;
  base = base.replace(/\/+$/, "");
  if (base.toLowerCase().endsWith("/v3")) base = base.slice(0, -3);
  base = base.replace(/\/+$/, "");
  return base || DEFAULT_GUIDE_PREFS_API_BASE;
}

function failureMessage(result: { readonly message?: string }): string {
  return typeof result.message === "string" && result.message.trim()
    ? result.message
    : "新手引导偏好服务暂时不可用。";
}

async function requestPrefs<T>(
  apiBase: string | undefined,
  path: string,
  init?: RequestInit,
): Promise<GuidePreferencesApiResult<T>> {
  try {
    const res = await requestSuperfishJson<T>(path, {
      baseUrl: normalizeGuideApiBase(apiBase),
      ...(init ?? {}),
    });
    if (res.ok) return { ok: true, data: res.data };
    return {
      ok: false,
      code: res.code,
      message: res.kind === "envelope" ? failureMessage(res) : res.message,
    };
  } catch {
    return { ok: false, code: "NETWORK_UNREACHABLE", message: "无法连接本地服务，请确认 DSH 正在运行。" };
  }
}

function parsePreferencesPayload(raw: unknown): GuidePreferencesPayload | null {
  if (!isRecord(raw)) return null;
  if (!isRecord(raw.preferences)) return null;
  const currentVersion = typeof raw.currentVersion === "string" && raw.currentVersion.trim()
    ? raw.currentVersion.trim()
    : GUIDE_PREFERENCE_VERSION;
  return { preferences: normalizeGuidePreferences(raw.preferences), currentVersion };
}

function postInit(body: unknown): RequestInit {
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

export async function fetchGuidePreferences(
  apiBase?: string,
): Promise<GuidePreferencesApiResult<GuidePreferencesPayload>> {
  const res = await requestPrefs<unknown>(apiBase, GUIDE_PREFERENCES_PATH, { method: "GET" });
  if (!res.ok) return res;
  const payload = parsePreferencesPayload(res.data);
  if (!payload) {
    return { ok: false, code: "INVALID_GUIDE_PREFS_RESPONSE", message: "新手引导偏好数据格式不正确。" };
  }
  return { ok: true, data: payload };
}

export async function saveGuideCardAction(
  action: GuideCardAction,
  version: string = GUIDE_PREFERENCE_VERSION,
  apiBase?: string,
): Promise<GuidePreferencesApiResult<GuidePreferencesPayload>> {
  const res = await requestPrefs<unknown>(
    apiBase,
    `${GUIDE_PREFERENCES_PATH}/card`,
    postInit({ version, action, actor: "owner" }),
  );
  if (!res.ok) return res;
  const payload = parsePreferencesPayload(res.data);
  if (!payload) {
    return { ok: false, code: "INVALID_GUIDE_PREFS_RESPONSE", message: "新手引导偏好数据格式不正确。" };
  }
  return { ok: true, data: payload };
}

export async function saveGuideTaskPointer(
  input: GuideTaskPointerInput,
  apiBase?: string,
): Promise<GuidePreferencesApiResult<GuidePreferencesPayload>> {
  const res = await requestPrefs<unknown>(
    apiBase,
    `${GUIDE_PREFERENCES_PATH}/task`,
    postInit({ ...input, actor: "owner" }),
  );
  if (!res.ok) return res;
  const payload = parsePreferencesPayload(res.data);
  if (!payload) {
    return { ok: false, code: "INVALID_GUIDE_PREFS_RESPONSE", message: "新手引导偏好数据格式不正确。" };
  }
  return { ok: true, data: payload };
}

export async function resetGuideTaskPointers(
  apiBase?: string,
): Promise<GuidePreferencesApiResult<GuidePreferencesPayload>> {
  const res = await requestPrefs<unknown>(
    apiBase,
    `${GUIDE_PREFERENCES_PATH}/reset`,
    postInit({ actor: "owner" }),
  );
  if (!res.ok) return res;
  const payload = parsePreferencesPayload(res.data);
  if (!payload) {
    return { ok: false, code: "INVALID_GUIDE_PREFS_RESPONSE", message: "新手引导偏好数据格式不正确。" };
  }
  return { ok: true, data: payload };
}

/**
 * Broadcast the private guide-open event: `OnboardingGuideEntry` opens the 新手指引 dialog and
 * `OnboardingFirstRunCard` steps aside, so the two onboarding surfaces never stack.
 */
export function dispatchGuideOpenEvent(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(GUIDE_OPEN_EVENT));
}

export function subscribeGuideOpenEvent(handler: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(GUIDE_OPEN_EVENT, handler);
  return () => {
    window.removeEventListener(GUIDE_OPEN_EVENT, handler);
  };
}

/**
 * Broadcast the private first-run-open event: the manual "重看首次提示" entry closes the guide
 * dialog first, then asks `OnboardingFirstRunCard` to open again for this mount only. It never
 * re-enables automatic display and never rewrites stored preferences.
 */
export function dispatchGuideIntroOpenEvent(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(GUIDE_INTRO_OPEN_EVENT));
}

export function subscribeGuideIntroOpenEvent(handler: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(GUIDE_INTRO_OPEN_EVENT, handler);
  return () => {
    window.removeEventListener(GUIDE_INTRO_OPEN_EVENT, handler);
  };
}
