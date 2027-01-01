/**
 * Deterministic bright-sea palette for「记忆与原话」— 晴海高饱和 (light / dark).
 * All colours are resolved in TS via the theme engine + mixOpaque/withAlpha (zero CSS mixing
 * functions, zero data URLs), so light / dark share one semantic token mapping and every
 * foreground/background pair used for readable text keeps WCAG contrast >= 4.5:1.
 */
import type { CSSProperties } from "react";
import { resolvePalette, tokensToCssVars, type ThemeTokens } from "../../theme.ts";
import { ensureContrastPair, mixOpaque, withAlpha, type ThemePalettePref } from "../../../shared/theme-colors.ts";

/**
 * Legacy sandbox palette kept for the existing sandbox contrast audit
 * (`tests/m6-w4-memory-vivid.test.tsx`). Production memory surfaces must NOT
 * consume this: it is independent from the host theme store and would override
 * the user's eight shared slots and paperGrain. Use `memoryTokensVars(tokens)`
 * (full global tokens resolved by theme-store) or `memoryAliasVars()` (local
 * aliases only) instead.
 */
export const MEMORY_PALETTE_PREF: ThemePalettePref = Object.freeze({
  version: 1,
  basePreset: "pure",
  preset: "custom",
  paperGrain: 0,
  light: Object.freeze({
    bg: "#F3F7FF",
    surface: "#FFFFFF",
    sidebar: "#EAF1FF",
    ink: "#101B33",
    ink2: "#34476B",
    accent: "#0B63F6",
    border: "#B7CCF2",
    hairline: "#DCE8FB",
  }),
  dark: Object.freeze({
    bg: "#0B1326",
    surface: "#14203B",
    sidebar: "#0F1930",
    ink: "#F4F8FF",
    ink2: "#C9D8F7",
    accent: "#5BA0FF",
    border: "#2D4370",
    hairline: "#1E315A",
  }),
});

export function memoryThemeVars(mode: "light" | "dark"): CSSProperties {
  const dark = mode === "dark";
  const tokens = resolvePalette(mode, false, MEMORY_PALETTE_PREF);
  const base = tokensToCssVars(tokens, "brain");
  const surface = tokens.surface;
  const bg = tokens.bg;

  // Paired soft backgrounds (opaque, precomputed) — readable text on top always stays >= 4.5:1.
  const soft = {
    gold: dark ? mixOpaque("#FFB020", 16, surface) : "#FFF6DC",
    blue: dark ? mixOpaque("#5BA0FF", 20, surface) : "#E6F0FF",
    accent: dark ? mixOpaque("#5BA0FF", 14, surface) : "#E6F0FF",
    coral: dark ? mixOpaque("#FF6B4A", 18, surface) : "#FFF0EA",
    emerald: dark ? mixOpaque("#10B981", 16, surface) : "#E4FBF1",
    violet: dark ? mixOpaque("#8B6BFF", 20, surface) : "#F0EBFF",
    cyan: dark ? mixOpaque("#06B6D4", 16, surface) : "#E0F8FC",
    ok: dark ? mixOpaque("#10B981", 16, surface) : "#E4FBF1",
    warn: dark ? mixOpaque("#FFB020", 16, surface) : "#FFF6DC",
    danger: dark ? mixOpaque("#FF5A50", 18, surface) : "#FEECEB",
  };

  // Contract accents stay exact when they already pass; otherwise nudge deterministically toward ink.
  const accentText = dark
    ? ensureContrastPair("#5BA0FF", [surface, bg, soft.accent], mode, 4.5)
    : ensureContrastPair("#0956D6", [surface, bg, soft.accent], mode, 4.5);
  const ink3 = ensureContrastPair(dark ? "#A3BBEB" : "#4E628A", [surface, bg, tokens.sidebar, soft.accent], mode, 4.5);
  const gold = ensureContrastPair(dark ? "#FFCC4D" : "#9A5B00", [surface, bg, soft.gold], mode, 4.5);
  const blueNode = ensureContrastPair(dark ? "#7FB4FF" : "#1D6FE0", [surface, bg, soft.blue], mode, 4.5);
  const ok = ensureContrastPair(dark ? "#34D399" : "#067A4F", [surface, bg, soft.ok], mode, 4.5);
  const warn = ensureContrastPair(dark ? "#FFCC4D" : "#9A5B00", [surface, bg, soft.warn], mode, 4.5);
  const danger = ensureContrastPair(dark ? "#FF7A6B" : "#D92D20", [surface, bg, soft.danger], mode, 4.5);

  const coral = dark ? "#FF8A70" : "#C83714";
  const emerald = dark ? "#34D399" : "#067A4F";
  const violet = dark ? "#B79CFF" : "#5B34D6";
  const cyan = dark ? "#38D9F5" : "#0B6E83";
  const blueGraphic = dark ? "#5BA0FF" : "#1D6FE0";

  // Contract tokens (explicit values; derived tokens from resolvePalette are overridden locally
  // so this sandbox keeps its bright-sea look regardless of the surrounding host theme).
  const overrides: Record<string, string> = {
    "--sf-bg": bg,
    "--sf-surface": surface,
    "--sf-sidebar": tokens.sidebar,
    "--sf-surface-subtle": dark ? "#0F1930" : "#EAF1FF",
    "--sf-surface-hover": dark ? "#1C2D52" : "#E0ECFF",
    "--sf-surface-well": dark ? "#0F1930" : "#F5F8FF",
    "--sf-code-well": dark ? "#0F1930" : "#EEF4FF",
    "--sf-border": dark ? "#2D4370" : "#B7CCF2",
    "--sf-border-strong": dark ? "#4766A8" : "#7FA3E8",
    "--sf-hairline": dark ? "#1E315A" : "#DCE8FB",
    "--sf-ink": tokens.ink,
    "--sf-ink-2": tokens.ink2,
    "--sf-ink-3": ink3,
    "--sf-ink-inv": dark ? "#0B1326" : "#FFFFFF",
    "--sf-accent": accentText,
    "--sf-accent-2": gold,
    "--sf-accent-soft": soft.accent,
    "--sf-accent-border": dark ? "rgba(91, 160, 255, 0.55)" : "#9DBDF7",
    "--sf-zone-accent": accentText,
    "--sf-zone-accent-2": gold,
    "--sf-zone-soft": soft.accent,
    "--sf-zone-line": dark ? "rgba(91, 160, 255, 0.45)" : "#9DBDF7",
    "--sf-focus-ring": accentText,
    "--sf-focus-halo": dark ? "rgba(91, 160, 255, 0.45)" : "rgba(11, 99, 246, 0.30)",
    "--sf-btn-primary-bg": dark ? "#1E6BFF" : "#0B63F6",
    "--sf-btn-primary-fg": "#FFFFFF",
    "--sf-btn-primary-hover-bg": dark ? "#235FE0" : "#004FDB",
    "--sf-ok": ok,
    "--sf-ok-soft": soft.ok,
    "--sf-ok-border": dark ? "rgba(52, 211, 153, 0.45)" : "#7CE3B8",
    "--sf-warn": warn,
    "--sf-warn-soft": soft.warn,
    "--sf-warn-border": dark ? "rgba(255, 204, 77, 0.45)" : "#FCD77F",
    "--sf-danger": danger,
    "--sf-danger-soft": soft.danger,
    "--sf-danger-border": dark ? "rgba(255, 122, 107, 0.45)" : "#FDA29B",
    "--atelier-base": bg,
    "--atelier-paper": surface,
    "--atelier-ink": tokens.ink,
    "--atelier-muted": tokens.ink2,
    "--atelier-accent": accentText,
    "--atelier-line": tokens.border,
  };

  const extras: Record<string, string> = {
    "--mem-paper": surface,
    "--mem-paper-warm": dark ? mixOpaque("#5BA0FF", 8, surface) : "#F5F8FF",
    "--mem-gold": gold,
    "--mem-gold-soft": soft.gold,
    "--mem-gold-line": dark ? withAlpha("#FFB020", 50) : "#F7C54B",
    "--mem-blue-node": blueNode,
    "--mem-blue-node-soft": soft.blue,
    "--mem-blue-node-line": dark ? withAlpha("#5BA0FF", 55) : "#9DBDF7",
    "--mem-quote-line": dark ? "#5BA0FF" : "#0B63F6",
    "--mem-highlight-bg": soft.warn,
    "--mem-highlight-ink": tokens.ink,
    "--mem-frame-mat": dark ? "#1C2D52" : "#EEF4FF",
    "--mem-frame-mat-line": dark ? "#2D4370" : "#C7DAF8",
    "--mem-node-circle-fill": dark ? mixOpaque("#5BA0FF", 22, surface) : mixOpaque("#0B63F6", 13, surface),
    "--mem-node-work-fill": dark ? mixOpaque("#FFCC4D", 18, surface) : mixOpaque("#FFB020", 20, surface),
    "--mem-node-quote-fill": dark ? mixOpaque("#5BA0FF", 12, surface) : mixOpaque("#0B63F6", 8, surface),
    "--mem-selected-bg": soft.accent,
    "--mem-coral": coral,
    "--mem-coral-soft": soft.coral,
    "--mem-emerald": emerald,
    "--mem-emerald-soft": soft.emerald,
    "--mem-violet": violet,
    "--mem-violet-soft": soft.violet,
    "--mem-cyan": cyan,
    "--mem-cyan-soft": soft.cyan,
    "--mem-blue-graphic": blueGraphic,
    "--folio-fibre": "none",
  };

  return { ...base, ...overrides, ...extras, colorScheme: mode } as CSSProperties;
}

/**
 * Local memory aliases only. Every value is a `var(--sf-*)` reference to the
 * shared theme tokens resolved by theme-store; no hex / rgb / paper override
 * lives here, so custom bg / surface / accent / ink and paperGrain flow through.
 * `--folio-fibre` is intentionally not redefined, letting the global paper
 * fibre inherited from the theme root paint dialog panels and memory surfaces.
 */
const MEMORY_GLOBAL_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  "--mem-paper": "var(--sf-surface)",
  "--mem-paper-warm": "var(--sf-surface-subtle)",
  "--mem-gold": "var(--sf-warn)",
  "--mem-gold-soft": "var(--sf-warn-soft)",
  "--mem-gold-line": "var(--sf-warn-border)",
  "--mem-blue-node": "var(--sf-accent)",
  "--mem-blue-node-soft": "var(--sf-accent-soft)",
  "--mem-blue-node-line": "var(--sf-accent-border)",
  "--mem-quote-line": "var(--sf-accent)",
  "--mem-highlight-bg": "var(--sf-warn-soft)",
  "--mem-highlight-ink": "var(--sf-ink)",
  "--mem-frame-mat": "var(--sf-surface-subtle)",
  "--mem-frame-mat-line": "var(--sf-hairline)",
  "--mem-node-circle-fill": "var(--sf-accent-soft)",
  "--mem-node-work-fill": "var(--sf-warn-soft)",
  "--mem-node-quote-fill": "var(--sf-accent-soft)",
  "--mem-selected-bg": "var(--sf-accent-soft)",
  "--mem-coral": "var(--sf-danger)",
  "--mem-coral-soft": "var(--sf-danger-soft)",
  "--mem-emerald": "var(--sf-ok)",
  "--mem-emerald-soft": "var(--sf-ok-soft)",
  "--mem-violet": "var(--sf-accent-2)",
  "--mem-violet-soft": "var(--sf-accent-soft)",
  "--mem-cyan": "var(--sf-accent)",
  "--mem-cyan-soft": "var(--sf-accent-soft)",
  "--mem-blue-graphic": "var(--sf-accent)",
});

/** Local aliases for portal / dialog roots that already inherit the shared tokens. */
export function memoryAliasVars(): CSSProperties {
  return { ...MEMORY_GLOBAL_ALIASES } as CSSProperties;
}

/**
 * Memory surface style built from the shared tokens resolved by theme-store
 * (`useThemeStore` + `resolvePalette`). It consumes — never redefines — the
 * eight user slots, semantic colours and `--folio-fibre`; the only local
 * properties added are `--mem-*` aliases mapping back to those shared tokens.
 */
export function memoryTokensVars(tokens: ThemeTokens): CSSProperties {
  return {
    ...tokensToCssVars(tokens, "brain"),
    ...MEMORY_GLOBAL_ALIASES,
    colorScheme: tokens.dark ? "dark" : "light",
  } as CSSProperties;
}
