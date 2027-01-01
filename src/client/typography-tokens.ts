/**
 * Single typography token source for SuperFish-owned UI
 * (`src/client/typography-tokens.ts`).
 *
 * - Four local preference tiers: 15 (standard/default), 16, 18, 20.
 * - Each tier maps to four integer-px roles (meta / body / title / heading)
 *   plus paired line heights. Every role in every tier stays >= 15px.
 * - `tokensToCssVars` merges `typographyCssVars(getTypographySize())`, so the
 *   shell root and every portal root that already consumes theme tokens get
 *   the same role variables.
 * - Storage is local-only and defensive: private mode / disabled storage /
 *   malformed values fall back to 15 and never throw. Nothing here touches
 *   host controls, `html`/`body` font-size or browser zoom.
 */
import { useSyncExternalStore } from "react";

export const TYPOGRAPHY_SIZES = [15, 16, 18, 20] as const;
export type TypographySize = (typeof TYPOGRAPHY_SIZES)[number];

export const DEFAULT_TYPOGRAPHY_SIZE: TypographySize = 15;
export const TYPOGRAPHY_MIN_SIZE = 15;
export const TYPOGRAPHY_STORAGE_KEY = "superfish.typography.size.v1";

export type TypographyRole = "meta" | "body" | "title" | "heading";

export interface TypographyRoleTokens {
  readonly size: number;
  readonly lineHeight: number;
}

export type TypographyScale = Readonly<Record<TypographyRole, TypographyRoleTokens>>;

/**
 * Frozen integer-px role table. The 15 tier matches the historical CSS
 * fallbacks: meta 15 / body 15 / title 18 / heading 22.
 */
export const TYPOGRAPHY_SCALES: Readonly<Record<TypographySize, TypographyScale>> = Object.freeze({
  15: Object.freeze({
    meta: Object.freeze({ size: 15, lineHeight: 22 }),
    body: Object.freeze({ size: 15, lineHeight: 22 }),
    title: Object.freeze({ size: 18, lineHeight: 24 }),
    heading: Object.freeze({ size: 22, lineHeight: 30 }),
  }),
  16: Object.freeze({
    meta: Object.freeze({ size: 15, lineHeight: 22 }),
    body: Object.freeze({ size: 16, lineHeight: 24 }),
    title: Object.freeze({ size: 19, lineHeight: 26 }),
    heading: Object.freeze({ size: 24, lineHeight: 32 }),
  }),
  18: Object.freeze({
    meta: Object.freeze({ size: 16, lineHeight: 24 }),
    body: Object.freeze({ size: 18, lineHeight: 28 }),
    title: Object.freeze({ size: 22, lineHeight: 30 }),
    heading: Object.freeze({ size: 28, lineHeight: 36 }),
  }),
  20: Object.freeze({
    meta: Object.freeze({ size: 18, lineHeight: 26 }),
    body: Object.freeze({ size: 20, lineHeight: 30 }),
    title: Object.freeze({ size: 24, lineHeight: 32 }),
    heading: Object.freeze({ size: 32, lineHeight: 40 }),
  }),
});

export function isTypographySize(value: unknown): value is TypographySize {
  return value === 15 || value === 16 || value === 18 || value === 20;
}

/** Coerce stored/raw input to a supported tier; anything else falls back to 15. */
export function normalizeTypographySize(value: unknown, fallback: TypographySize = DEFAULT_TYPOGRAPHY_SIZE): TypographySize {
  if (isTypographySize(value)) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed !== "") {
      const numeric = Number(trimmed);
      if (isTypographySize(numeric)) return numeric;
    }
  }
  return isTypographySize(fallback) ? fallback : DEFAULT_TYPOGRAPHY_SIZE;
}

export function typographyRolesFor(size: TypographySize): TypographyScale {
  return TYPOGRAPHY_SCALES[normalizeTypographySize(size)];
}

/** CSS custom properties for one tier; consumed by `tokensToCssVars`. */
export function typographyCssVars(size: TypographySize = DEFAULT_TYPOGRAPHY_SIZE): Record<string, string> {
  const scale = typographyRolesFor(size);
  return {
    "--sf-font-meta": `${scale.meta.size}px`,
    "--sf-font-body": `${scale.body.size}px`,
    "--sf-font-title": `${scale.title.size}px`,
    "--sf-font-heading": `${scale.heading.size}px`,
    "--sf-leading-meta": `${scale.meta.lineHeight}px`,
    "--sf-leading-body": `${scale.body.lineHeight}px`,
    "--sf-leading-title": `${scale.title.lineHeight}px`,
    "--sf-leading-heading": `${scale.heading.lineHeight}px`,
    "--sf-font-delta": `${scale.body.size - TYPOGRAPHY_MIN_SIZE}px`,
  };
}

let currentSize: TypographySize | null = null;
const listeners = new Set<() => void>();

function safeStorage(): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

function readStoredSize(): TypographySize {
  try {
    const raw = safeStorage()?.getItem(TYPOGRAPHY_STORAGE_KEY);
    return normalizeTypographySize(raw);
  } catch {
    return DEFAULT_TYPOGRAPHY_SIZE;
  }
}

/** Current tier (lazy local-storage hydration, safe when storage is unavailable). */
export function getTypographySize(): TypographySize {
  if (currentSize === null) currentSize = readStoredSize();
  return currentSize;
}

/**
 * Update every element that already carries our typography variables in place
 * (shell root, rail, dialogs, select popovers, toasts). Only elements that
 * already declare `--sf-font-*` are touched — never html/body/host controls.
 */
function syncDomTypography(size: TypographySize): void {
  if (typeof document === "undefined") return;
  const vars = typographyCssVars(size);
  let nodes: NodeListOf<HTMLElement>;
  try {
    nodes = document.querySelectorAll<HTMLElement>(
      '[style*="--sf-font-body"],[style*="--sf-font-meta"],[style*="--sf-font-title"],[style*="--sf-font-heading"]',
    );
  } catch {
    return;
  }
  for (const el of Array.from(nodes)) {
    try {
      for (const [key, value] of Object.entries(vars)) el.style.setProperty(key, value);
    } catch {
      // A detached or exotic node must never break the preference change.
    }
  }
}

export function subscribeTypographySize(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function notifyTypographyListeners(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // Listener failures must not break the store or other subscribers.
    }
  }
}

/**
 * Persist and apply a tier immediately in the current window. Invalid input is
 * ignored. When storage is unavailable the in-memory tier still applies.
 */
export function setTypographySize(size: TypographySize): void {
  if (!isTypographySize(size)) return;
  const previous = getTypographySize();
  currentSize = size;
  try {
    safeStorage()?.setItem(TYPOGRAPHY_STORAGE_KEY, String(size));
  } catch {
    // Storage may be disabled/full; the in-memory preference still wins.
  }
  syncDomTypography(size);
  if (previous !== size) notifyTypographyListeners();
}

/** React binding for settings controls and any component that shows the active tier. */
export function useTypographySize(): TypographySize {
  return useSyncExternalStore(subscribeTypographySize, getTypographySize, () => DEFAULT_TYPOGRAPHY_SIZE);
}

/** Test isolation helper: clears listeners and the in-memory tier (storage is cleared too). */
export function resetTypographySizeForTests(): void {
  listeners.clear();
  currentSize = null;
  try {
    safeStorage()?.removeItem(TYPOGRAPHY_STORAGE_KEY);
  } catch {
    // ignore unavailable storage in tests
  }
}
