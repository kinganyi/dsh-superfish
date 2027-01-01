/**
 * Browser-side singleton store for loading tips (`src/client/components/loading-tips.ts`).
 *
 * - Starts from `BUILTIN_LOADING_TIPS` and never issues a request at module load.
 * - `SfLoading` calls `ensureLoadingTipsLoaded()` from its mount effect.
 * - Reads/writes go through the existing `fetchSuperfish` transport (`/loading-tips`).
 * - All failures are silent for reads (the loading UI must keep working offline or when
 *   the route is unavailable); writes return the transport's message verbatim to the UI.
 * - Stored lists are read tolerantly (`sanitizeStoredLoadingTips`) so saved long rows
 *   survive intact, and every non-blank stored tip is eligible for display: `SfLoading`
 *   renders the full text and lets CSS wrap it naturally (no 20-char display filter).
 *
 * The future settings editor can subscribe with `useLoadingTips()` and call
 * `saveLoadingTips()` / `resetLoadingTips()`; `getLoadingTipsDefaults()` exposes the
 * immutable built-in list for "恢复默认" previews.
 */
import { useSyncExternalStore } from "react";
import {
  fetchSuperfish,
  jsonRequestInit,
  type FetchResult,
} from "../api.ts";
import {
  BUILTIN_LOADING_TIPS,
  LOADING_TIPS_STORED_ITEM_MAX_LENGTH,
  countTipVisibleChars,
  normalizeLoadingTips,
  sanitizeStoredLoadingTips,
  type LoadingTipsPayload,
  type LoadingTipsSaveResult,
} from "../../shared/loading-tips.ts";

export type { LoadingTipsPayload, LoadingTipsSaveResult };

let current: readonly string[] = BUILTIN_LOADING_TIPS;
let loaded = false;
let attempted = false;
let generation = 0;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      /* a broken subscriber must never break the loading UI */
    }
  }
}

function setCurrent(next: readonly string[]): void {
  current = next;
  notify();
}

/** Stable snapshot reference until the next successful update. */
export function getLoadingTipsSnapshot(): readonly string[] {
  return current;
}

/** Immutable built-in list (for editor defaults / reset preview). */
export function getLoadingTipsDefaults(): readonly string[] {
  return BUILTIN_LOADING_TIPS;
}

export function subscribeLoadingTips(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** React hook used by `SfLoading` and the settings editor. */
export function useLoadingTips(): readonly string[] {
  return useSyncExternalStore(subscribeLoadingTips, getLoadingTipsSnapshot, getLoadingTipsSnapshot);
}

/**
 * True when `tip` is a non-blank string (at least 1 visible character after stripping
 * whitespace/invisible format chars) within the stored code-point safety cap.
 * Length alone never disqualifies a tip: long sentences wrap onto multiple lines.
 */
export function isDisplayableLoadingTip(tip: unknown): tip is string {
  if (typeof tip !== "string") return false;
  if (countTipVisibleChars(tip) < 1) return false;
  return Array.from(tip).length <= LOADING_TIPS_STORED_ITEM_MAX_LENGTH;
}

/**
 * The pool loading UIs may render: every non-blank entry in `current` passes
 * `isDisplayableLoadingTip` (including 20+ character tips, which wrap in full).
 * Only when the store holds nothing non-blank do built-in tips win.
 */
export function getDisplayableLoadingTips(): readonly string[] {
  const visible = current.filter(isDisplayableLoadingTip);
  if (visible.length > 0) return visible;
  const builtin = BUILTIN_LOADING_TIPS.filter(isDisplayableLoadingTip);
  return builtin.length > 0 ? builtin : ["正在加载…"];
}

/**
 * Pick a tip at random, optionally avoiding `exclude`.
 * Every non-blank displayable tip is eligible (long tips are never skipped);
 * when the list is empty or only holds the excluded tip, falls back gracefully.
 */
export function pickLoadingTip(exclude?: string, rand: () => number = Math.random): string {
  const fallback = getDisplayableLoadingTips();
  if (fallback.length === 0) return "正在加载…";
  const fresh = typeof exclude === "string" && exclude.length > 0
    ? fallback.filter((tip) => tip !== exclude)
    : fallback;
  const pool = fresh.length > 0 ? fresh : fallback;
  let roll = 0;
  try {
    roll = typeof rand === "function" ? Number(rand()) : 0;
  } catch {
    roll = 0;
  }
  if (!Number.isFinite(roll) || roll < 0) roll = 0;
  if (roll >= 1) roll = 0.999999999;
  const index = Math.floor(roll * pool.length);
  return pool[index] ?? pool[0]!;
}

/**
 * Fetch `GET /loading-tips` and adopt the sanitized list. Never throws; failures keep
 * the built-in or previously loaded tips. Concurrent calls share one request.
 *
 * Non-forced calls make at most one attempt per module lifetime: a failed/invalid
 * response is remembered (`attempted`) so later `<SfLoading>` mounts do not spam
 * `GET /loading-tips`. `force = true` bypasses that guard for an explicit retry.
 */
export function ensureLoadingTipsLoaded(force = false): Promise<void> {
  if (!force && (loaded || attempted)) return Promise.resolve();
  if (inflight) return inflight;
  attempted = true;
  const startedAt = generation;
  const task = (async (): Promise<void> => {
    try {
      const res = await fetchSuperfish<LoadingTipsPayload>("/loading-tips");
      if (!res.ok || !res.data) return;
      // Tolerant read: keep stored rows (including long sentences) in the snapshot
      // so both SfLoading and the settings editor show them in full.
      const sanitized = sanitizeStoredLoadingTips(res.data.tips);
      if (!sanitized.ok) return;
      if (generation !== startedAt) return; // a save/reset finished while this GET was in flight
      loaded = true;
      setCurrent(sanitized.tips);
    } catch {
      /* keep builtin/existing tips silently */
    }
  })().finally(() => {
    if (inflight === task) inflight = null;
  });
  inflight = task;
  return task;
}

/**
 * Validate then `POST /loading-tips`. Invalid input never hits the network.
 * On success the store adopts the saved list (normalized); failures are returned as-is.
 */
export async function saveLoadingTips(raw: readonly string[]): Promise<FetchResult<LoadingTipsSaveResult>> {
  const normalized = normalizeLoadingTips(raw);
  if (!normalized.ok) {
    return { ok: false, code: normalized.code, message: normalized.message };
  }
  const res = await fetchSuperfish<LoadingTipsSaveResult>(
    "/loading-tips",
    jsonRequestInit({ tips: normalized.tips, actor: "owner" }),
  );
  if (res.ok) {
    const fromServer = res.data && Array.isArray(res.data.tips)
      ? normalizeLoadingTips(res.data.tips)
      : null;
    const tips = fromServer && fromServer.ok ? fromServer.tips : normalized.tips;
    generation += 1;
    loaded = true;
    setCurrent(tips);
  }
  return res;
}

/** `POST /loading-tips/reset`; adopts the returned default list on success. */
export async function resetLoadingTips(): Promise<FetchResult<LoadingTipsSaveResult>> {
  const res = await fetchSuperfish<LoadingTipsSaveResult>(
    "/loading-tips/reset",
    jsonRequestInit({ actor: "owner" }),
  );
  if (res.ok) {
    const fromServer = res.data && Array.isArray(res.data.tips)
      ? normalizeLoadingTips(res.data.tips)
      : null;
    generation += 1;
    loaded = true;
    setCurrent(fromServer && fromServer.ok ? fromServer.tips : BUILTIN_LOADING_TIPS);
  }
  return res;
}
