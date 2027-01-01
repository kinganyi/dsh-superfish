/**
 * Per-project local draft for the goal editor (S04).
 *
 * Mirrors `steeringDrafts.ts`: module memory + persistent `localStorage` so switching projects,
 * closing the dialog, or closing/reopening the window never discards what the user already typed.
 * Never talks to the server and never activates a goal on its own — only explicit 保存目标 does that.
 */
export interface GoalDraftValue {
  readonly text: string;
  readonly question: string;
  /** Goal version the local draft was written against (for the stale-version hint). */
  readonly baseVersion?: number;
  /** Last save timestamp (ms); optional when reading older persisted entries without `savedAt`. */
  readonly savedAt?: number;
}

const KEY_PREFIX = "superfish.goalDraft.v1:";
const memory = new Map<string, GoalDraftValue>();

function storage(): Storage | undefined {
  try {
    if (typeof window !== "undefined" && window.localStorage) return window.localStorage;
    return typeof localStorage !== "undefined" ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

function keyOf(projectId: string): string {
  return KEY_PREFIX + projectId;
}

function normalize(raw: unknown): GoalDraftValue | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as { text?: unknown; question?: unknown; baseVersion?: unknown; savedAt?: unknown };
  if (typeof value.text !== "string") return undefined;
  const question = typeof value.question === "string" ? value.question : "";
  if (!value.text && !question) return undefined;
  return {
    text: value.text,
    question,
    ...(typeof value.baseVersion === "number" && Number.isFinite(value.baseVersion) ? { baseVersion: value.baseVersion } : {}),
    ...(typeof value.savedAt === "number" && Number.isFinite(value.savedAt) ? { savedAt: value.savedAt } : {}),
  };
}

export function loadGoalDraft(projectId: string): GoalDraftValue | undefined {
  if (!projectId) return undefined;
  const cached = memory.get(projectId);
  if (cached) return cached;
  try {
    const raw = storage()?.getItem(keyOf(projectId));
    if (!raw) return undefined;
    const value = normalize(JSON.parse(raw));
    if (value) memory.set(projectId, value);
    return value;
  } catch {
    return undefined;
  }
}

export function saveGoalDraft(projectId: string, value: GoalDraftValue): void {
  if (!projectId) return;
  const normalized = normalize(value);
  if (!normalized) {
    clearGoalDraft(projectId);
    return;
  }
  const clean: GoalDraftValue = { ...normalized, savedAt: normalized.savedAt ?? Date.now() };
  memory.set(projectId, clean);
  try {
    storage()?.setItem(keyOf(projectId), JSON.stringify(clean));
  } catch {
    // localStorage can be unavailable or full; the in-memory copy still survives in-session switches.
  }
}

export function clearGoalDraft(projectId: string): void {
  if (!projectId) return;
  memory.delete(projectId);
  try {
    storage()?.removeItem(keyOf(projectId));
  } catch {
    // ignore
  }
}

/** Test helper: drop every goal draft in memory and localStorage without touching other keys. */
export function clearAllGoalDraftsForTest(): void {
  memory.clear();
  try {
    const store = storage();
    if (!store) return;
    const keys: string[] = [];
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i);
      if (key && key.startsWith(KEY_PREFIX)) keys.push(key);
    }
    for (const key of keys) store.removeItem(key);
  } catch {
    // ignore
  }
}
