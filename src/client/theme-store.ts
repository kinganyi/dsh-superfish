/**
 * Client theme store (`src/client/theme-store.ts`, R-48 Phase 1).
 *
 * Module-level singleton with zero network calls and zero automatic GETs:
 *  - `hydrateThemeFromOverview` only consumes an already-fetched overview payload.
 *  - `applyThemeMode` is purely local (saving mode is the caller's decision).
 *  - Colour writes go through `saveThemeColorsToServer` / `resetThemeColorsToServer`
 *    and adopt the new palette only after a real 2xx saved response.
 *  - Full-site preview is a session-only `previewPref` override; it never writes.
 *
 * One DOM observer (document root/body attributes + OS media query) keeps the
 * host dark state live for `themeMode === "auto"`. Importing this module never
 * touches the network.
 */
import { useMemo, useSyncExternalStore } from "react";
import {
  DEFAULT_THEME_PALETTE,
  isLegacyNamedPalette,
  resolveThemePalette,
  validateThemePaletteInput,
  type PaletteMode,
  type ThemePalettePref,
  type ThemeTokens,
} from "../shared/theme-colors.ts";
import {
  detectDshDarkMode,
  resolvePalette,
  type ThemeMode,
  type ZoneId,
} from "./theme.ts";
import type { SettingsOverviewDto } from "./api.ts";
import { resetThemeColors, saveThemeColors } from "./preferences.ts";

export type ThemeColorSource = "default" | "saved" | "unavailable" | "local";

export interface ThemeStoreState {
  readonly themeMode: ThemeMode;
  readonly hostDark: boolean;
  readonly pref: ThemePalettePref;
  readonly source: ThemeColorSource;
  readonly previewPref: ThemePalettePref | null;
  readonly saving: boolean;
  readonly hydrated: boolean;
}

export interface ThemeActionError {
  readonly code: string;
  readonly message: string;
}

export interface ThemeActionResult {
  readonly ok: boolean;
  readonly pref?: ThemePalettePref;
  readonly error?: ThemeActionError;
}

function isThemeMode(value: unknown): value is ThemeMode {
  return value === "auto" || value === "light" || value === "dark";
}

function readHostDarkNow(): boolean {
  if (typeof document === "undefined") return false;
  try {
    const docEl = document.documentElement;
    const body = document.body;
    const docTheme = docEl?.getAttribute("data-theme");
    if (docTheme === "dark") return true;
    if (docTheme === "light") return false;
    const bodyTheme = body?.getAttribute("data-theme");
    if (bodyTheme === "dark") return true;
    if (bodyTheme === "light") return false;
    if (docEl?.classList.contains("dark") || body?.classList.contains("dark")) return true;
    if (docEl?.classList.contains("light") || body?.classList.contains("light")) {
      const src = docEl?.getAttribute("data-ds-theme-source");
      if (src !== "dark" && !body?.hasAttribute("data-ds-dark-theme")) return false;
    }
    return detectDshDarkMode();
  } catch {
    return false;
  }
}

const INITIAL_STATE: ThemeStoreState = Object.freeze({
  themeMode: "auto",
  hostDark: readHostDarkNow(),
  pref: DEFAULT_THEME_PALETTE,
  source: "default",
  previewPref: null,
  saving: false,
  hydrated: false,
});

let state: ThemeStoreState = INITIAL_STATE;
const listeners = new Set<() => void>();
/** Monotonic mutation id: responses from superseded save/reset calls are ignored. */
let mutationSeq = 0;

function prefKey(pref: ThemePalettePref): string {
  return JSON.stringify(pref);
}

function samePref(a: ThemePalettePref | null, b: ThemePalettePref | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return prefKey(a) === prefKey(b);
}

function notify(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // A listener failure must never break the store or other subscribers.
    }
  }
}

function staleMutationResult(code: string): ThemeActionResult {
  return {
    ok: false,
    error: { code, message: "配色请求已过期，已采用较新的结果。" },
  };
}

interface StatePatch {
  readonly themeMode?: ThemeMode;
  readonly hostDark?: boolean;
  readonly pref?: ThemePalettePref;
  readonly source?: ThemeColorSource;
  readonly previewPref?: ThemePalettePref | null;
  readonly saving?: boolean;
  readonly hydrated?: boolean;
}

function applyPatch(patch: StatePatch, shouldNotify: boolean): boolean {
  let changed = false;
  const next: {
    themeMode: ThemeMode;
    hostDark: boolean;
    pref: ThemePalettePref;
    source: ThemeColorSource;
    previewPref: ThemePalettePref | null;
    saving: boolean;
    hydrated: boolean;
  } = { ...state };

  if (patch.themeMode !== undefined && patch.themeMode !== state.themeMode) {
    next.themeMode = patch.themeMode;
    changed = true;
  }
  if (patch.hostDark !== undefined && patch.hostDark !== state.hostDark) {
    next.hostDark = patch.hostDark;
    changed = true;
  }
  if (patch.pref !== undefined && !samePref(patch.pref, state.pref)) {
    next.pref = patch.pref;
    changed = true;
  }
  if (patch.source !== undefined && patch.source !== state.source) {
    next.source = patch.source;
    changed = true;
  }
  if (patch.previewPref !== undefined && !samePref(patch.previewPref, state.previewPref)) {
    next.previewPref = patch.previewPref;
    changed = true;
  }
  if (patch.saving !== undefined && patch.saving !== state.saving) {
    next.saving = patch.saving;
    changed = true;
  }
  if (patch.hydrated !== undefined && patch.hydrated !== state.hydrated) {
    next.hydrated = patch.hydrated;
    changed = true;
  }

  if (!changed) return false;
  state = Object.freeze(next);
  if (shouldNotify) notify();
  return true;
}

/** Stable snapshot reference: changes only when a real state field changed. */
export function getThemeSnapshot(): ThemeStoreState {
  return state;
}

export function subscribeThemeStore(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) startHostObserver();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) stopHostObserver();
  };
}

let observer: MutationObserver | null = null;
let mediaQuery: MediaQueryList | null = null;
let observerInstalled = false;

function syncHostFromDom(shouldNotify: boolean): void {
  const nextHostDark = readHostDarkNow();
  if (nextHostDark === state.hostDark) return;
  // When the user forced light/dark, a host change does not change the visible
  // palette; keep hostDark current without waking subscribers.
  applyPatch({ hostDark: nextHostDark }, shouldNotify && state.themeMode === "auto");
}

function onHostDomChange(): void {
  syncHostFromDom(true);
}

function startHostObserver(): void {
  if (observerInstalled || typeof document === "undefined") return;
  observerInstalled = true;
  syncHostFromDom(true);
  try {
    const docEl = document.documentElement;
    const body = document.body;
    if (typeof MutationObserver !== "undefined") {
      observer = new MutationObserver(onHostDomChange);
      const options: MutationObserverInit = {
        attributes: true,
        attributeFilter: ["data-theme", "class", "style", "data-ds-theme-source", "data-ds-dark-theme"],
      };
      if (docEl) observer.observe(docEl, options);
      if (body) observer.observe(body, options);
    }
  } catch {
    observer = null;
  }
  try {
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
      if (mediaQuery) {
        if (typeof mediaQuery.addEventListener === "function") {
          mediaQuery.addEventListener("change", onHostDomChange);
        } else if (typeof mediaQuery.addListener === "function") {
          mediaQuery.addListener(onHostDomChange);
        }
      }
    }
  } catch {
    mediaQuery = null;
  }
}

function stopHostObserver(): void {
  if (!observerInstalled) return;
  observerInstalled = false;
  try {
    observer?.disconnect();
  } catch {
    /* observer already gone */
  }
  observer = null;
  try {
    if (mediaQuery) {
      if (typeof mediaQuery.removeEventListener === "function") {
        mediaQuery.removeEventListener("change", onHostDomChange);
      } else if (typeof mediaQuery.removeListener === "function") {
        mediaQuery.removeListener(onHostDomChange);
      }
    }
  } catch {
    /* media query listener already gone */
  }
  mediaQuery = null;
}

/** Test isolation helper: restores initial state and disconnects observers/subscribers. */
export function resetThemeStoreForTests(): void {
  stopHostObserver();
  listeners.clear();
  mutationSeq += 1;
  state = Object.freeze({ ...INITIAL_STATE, hostDark: readHostDarkNow() });
}

/**
 * Fresh-mount baseline when no cached overview exists: matches the historical
 * first-paint default (auto + pure) without waking subscribers during render.
 */
export function resetThemeStoreToDefaults(shouldNotify = false): void {
  mutationSeq += 1;
  const next = { ...INITIAL_STATE, hostDark: readHostDarkNow() };
  if (JSON.stringify(next) === JSON.stringify(state)) return;
  state = Object.freeze(next);
  if (shouldNotify) notify();
}

/**
 * Adopt theme fields from an already-fetched `/settings/overview` payload.
 * Older overview stubs without `themeColors` keep the current palette.
 */
export function hydrateThemeFromOverview(
  prefs?: SettingsOverviewDto["prefs"] | null,
): void {
  if (!prefs || typeof prefs !== "object") return;
  const patch: {
    themeMode?: ThemeMode;
    pref?: ThemePalettePref;
    source?: ThemeColorSource;
    hydrated?: boolean;
  } = {};
  if (isThemeMode(prefs.themeMode)) patch.themeMode = prefs.themeMode;
  const colors = prefs.themeColors;
  if (colors && typeof colors === "object") {
    if (colors.source === "unavailable") {
      patch.source = "unavailable";
    } else if (colors.source === "saved" || colors.source === "default") {
      patch.pref = resolveThemePalette(colors.pref);
      patch.source = colors.source;
    }
  }
  patch.hydrated = true;
  applyPatch(patch, true);
}

/** Local theme-mode switch (no network); the caller persists via `/settings/prefs`. */
export function applyThemeMode(mode: ThemeMode): void {
  if (!isThemeMode(mode)) return;
  applyPatch({ themeMode: mode }, true);
}

/**
 * Session-only full-site preview override; `null` restores the saved palette.
 * Legacy named presets are retired and cannot preview: passing one falls back
 * to the saved palette (`previewPref = null`) instead of rendering old pure.
 * Explicit custom previews (including paperGrain-only differences) are rebased
 * onto the current brand slots while keeping their custom paperGrain.
 */
export function setThemePreview(pref: ThemePalettePref | null): void {
  if (pref == null || isLegacyNamedPalette(pref)) {
    applyPatch({ previewPref: null }, true);
    return;
  }
  if (typeof pref !== "object" || !("version" in pref) || !("basePreset" in pref)) {
    applyPatch({ previewPref: null }, true);
    return;
  }
  const normalized = resolveThemePalette(pref);
  applyPatch({ previewPref: normalized }, true);
}

export function resolveEffectivePalette(
  themeMode: ThemeMode,
  hostDark: boolean,
  pref: ThemePalettePref | null,
): ThemeTokens {
  return resolvePalette(themeMode, hostDark, pref);
}

/** Non-hook read of the palette that should currently be painted. */
export function resolveStorePalette(_zone?: ZoneId): ThemeTokens {
  if (typeof document !== "undefined" && listeners.size === 0) {
    syncHostFromDom(false);
  }
  const active = state.previewPref ?? state.pref;
  return resolvePalette(state.themeMode, state.hostDark, active);
}

export function useThemeStore(): ThemeStoreState {
  // Pick up a host theme changed while nobody was subscribed (e.g. a fresh
  // module instance after navigation) before reading the external snapshot.
  if (typeof document !== "undefined" && listeners.size === 0) {
    syncHostFromDom(false);
  }
  return useSyncExternalStore(subscribeThemeStore, getThemeSnapshot, getThemeSnapshot);
}

/** Resolved token set for the active mode and saved/session-preview palette. */
export function useResolvedPalette(_zone?: ZoneId): ThemeTokens {
  const snapshot = useThemeStore();
  const active = snapshot.previewPref ?? snapshot.pref;
  return useMemo(
    () => resolvePalette(snapshot.themeMode, snapshot.hostDark, active),
    [snapshot.themeMode, snapshot.hostDark, active],
  );
}

export async function saveThemeColorsToServer(pref: ThemePalettePref): Promise<ThemeActionResult> {
  const validated = validateThemePaletteInput(pref);
  if (!validated.ok) {
    return { ok: false, error: { code: validated.code, message: validated.message } };
  }
  const requestId = ++mutationSeq;
  applyPatch({ saving: true }, true);
  try {
    const res = await saveThemeColors(validated.value);
    if (requestId !== mutationSeq) return staleMutationResult("THEME_COLORS_SAVE_STALE");
    if (!res.ok) {
      applyPatch({ saving: false }, true);
      return { ok: false, error: { code: res.code, message: res.message } };
    }
    if (!res.data || res.data.saved !== true) {
      applyPatch({ saving: false }, true);
      return {
        ok: false,
        error: { code: "THEME_COLORS_SAVE_FAILED", message: "配色保存未生效，请稍后重试。" },
      };
    }
    const savedPref = resolveThemePalette(res.data.pref ?? validated.value);
    applyPatch(
      {
        pref: savedPref,
        source: "saved",
        previewPref: null,
        hydrated: true,
        saving: false,
      },
      true,
    );
    return { ok: true, pref: savedPref };
  } catch (err) {
    if (requestId !== mutationSeq) return staleMutationResult("THEME_COLORS_SAVE_STALE");
    applyPatch({ saving: false }, true);
    return {
      ok: false,
      error: {
        code: "THEME_COLORS_SAVE_FAILED",
        message: err instanceof Error && err.message ? err.message : "配色保存失败，请稍后重试。",
      },
    };
  }
}

export async function resetThemeColorsToServer(mode: "light" | "dark" | "all"): Promise<ThemeActionResult> {
  if (mode !== "light" && mode !== "dark" && mode !== "all") {
    return { ok: false, error: { code: "INVALID_THEME_RESET_MODE", message: "请选择要恢复的配色范围。" } };
  }
  const requestId = ++mutationSeq;
  applyPatch({ saving: true }, true);
  try {
    const res = await resetThemeColors(mode);
    if (requestId !== mutationSeq) return staleMutationResult("THEME_COLORS_RESET_STALE");
    if (!res.ok) {
      applyPatch({ saving: false }, true);
      return { ok: false, error: { code: res.code, message: res.message } };
    }
    if (!res.data || res.data.saved !== true) {
      applyPatch({ saving: false }, true);
      return {
        ok: false,
        error: { code: "THEME_COLORS_RESET_FAILED", message: "配色恢复未生效，请稍后重试。" },
      };
    }
    const savedPref = resolveThemePalette(res.data.pref ?? state.pref);
    applyPatch(
      {
        pref: savedPref,
        source: "saved",
        previewPref: null,
        hydrated: true,
        saving: false,
      },
      true,
    );
    return { ok: true, pref: savedPref };
  } catch (err) {
    if (requestId !== mutationSeq) return staleMutationResult("THEME_COLORS_RESET_STALE");
    applyPatch({ saving: false }, true);
    return {
      ok: false,
      error: {
        code: "THEME_COLORS_RESET_FAILED",
        message: err instanceof Error && err.message ? err.message : "配色恢复失败，请稍后重试。",
      },
    };
  }
}

/** Export for non-hook consumers that need the concrete mode actually painted. */
export function resolvedPaletteMode(themeMode: ThemeMode, hostDark: boolean): PaletteMode {
  return themeMode === "dark" || (themeMode === "auto" && hostDark) ? "dark" : "light";
}

// Contract aliases kept alongside the explicit R-48 Phase 1 export names.
export const subscribe = subscribeThemeStore;
export const hydrateFromOverview = hydrateThemeFromOverview;
export const setThemeMode = applyThemeMode;
export const setPreviewPref = setThemePreview;
export const saveColors = saveThemeColorsToServer;
export const resetColors = resetThemeColorsToServer;
