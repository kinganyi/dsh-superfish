/**
 * Deterministic bright-sea palette for 「现场」 (`src/client/field/palette.ts`).
 *
 * All colours resolve in TS through the shared theme engine (no CSS mixing functions),
 * so light and dark modes share one semantic token map while every readable text pair
 * keeps WCAG contrast >= 4.5:1. Scene containers (`StageLens`/`FocusCorners`/
 * `InspectionPanel`/`CommissionSheet`/`SfDialog`) inherit these `--sf-*` variables.
 */
import type { CSSProperties } from "react";
import { resolvePalette, tokensToCssVars, type ThemeTokens } from "../theme.ts";
import { ensureContrastPair, mixOpaque, type ThemePalettePref } from "../../shared/theme-colors.ts";

/**
 * Legacy bright-sea field palette kept only for sandbox / audit compatibility.
 * Production `FieldSpacePage` no longer reads this; it consumes `fieldTokensVars`
 * built from theme-store tokens so custom slots and paperGrain flow through.
 */
export const FIELD_PALETTE_PREF: ThemePalettePref = Object.freeze({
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

export function fieldThemeVars(mode: "light" | "dark"): CSSProperties {
  const dark = mode === "dark";
  const tokens = resolvePalette(mode, false, FIELD_PALETTE_PREF);
  const base = tokensToCssVars(tokens, "warroom");
  const surface = tokens.surface;
  const bg = tokens.bg;

  // Paired soft backgrounds (opaque, precomputed): every on-soft text token stays >= 4.5:1.
  const soft = {
    blue: dark ? mixOpaque("#5BA0FF", 20, surface) : "#EAF1FF",
    accent: dark ? mixOpaque("#5BA0FF", 16, surface) : "#E6F0FF",
    gold: dark ? mixOpaque("#FFB020", 16, surface) : "#FFF6DC",
    coral: dark ? mixOpaque("#FF6B4A", 18, surface) : "#FFF0EA",
    emerald: dark ? mixOpaque("#10B981", 16, surface) : "#E4FBF1",
    violet: dark ? mixOpaque("#8B6BFF", 20, surface) : "#F0EBFF",
    ok: dark ? mixOpaque("#10B981", 16, surface) : "#E4FBF1",
    warn: dark ? mixOpaque("#FFB020", 16, surface) : "#FFF6DC",
    danger: dark ? mixOpaque("#FF5A50", 18, surface) : "#FEECEB",
  };

  const accentText = dark
    ? ensureContrastPair("#7FB4FF", [surface, bg, soft.accent, soft.blue], mode, 4.5)
    : ensureContrastPair("#0956D6", [surface, bg, soft.accent, soft.blue], mode, 4.5);
  const ink3 = ensureContrastPair(dark ? "#A3BBEB" : "#4E628A", [surface, bg, tokens.sidebar, soft.blue], mode, 4.5);
  const gold = ensureContrastPair(dark ? "#FFCC4D" : "#9A5B00", [surface, bg, soft.gold], mode, 4.5);
  const ok = ensureContrastPair(dark ? "#34D399" : "#067A4F", [surface, bg, soft.ok, soft.emerald], mode, 4.5);
  const warn = ensureContrastPair(dark ? "#FFCC4D" : "#9A5B00", [surface, bg, soft.warn], mode, 4.5);
  const danger = ensureContrastPair(dark ? "#FF7A6B" : "#B42318", [surface, bg, soft.danger], mode, 4.5);
  const coral = dark ? "#FF8A70" : "#B42318";
  const emerald = dark ? "#34D399" : "#067A4F";
  const violet = dark ? "#B79CFF" : "#5B34D6";

  const overrides: Record<string, string> = {
    "--sf-bg": bg,
    "--sf-surface": surface,
    "--sf-sidebar": tokens.sidebar,
    "--sf-surface-subtle": dark ? "#182846" : "#EAF1FF",
    "--sf-surface-hover": dark ? "#1C2D52" : "#E0ECFF",
    "--sf-surface-well": dark ? "#101B33" : "#F5F8FF",
    "--sf-code-well": dark ? "#101B33" : "#EEF4FF",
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
    "--sf-btn-primary-hover-bg": dark ? "#1758D6" : "#004FDB",
    "--sf-ok": ok,
    "--sf-ok-soft": soft.ok,
    "--sf-ok-border": dark ? "rgba(52, 211, 153, 0.45)" : "#7CE3B8",
    "--sf-warn": warn,
    "--sf-warn-soft": soft.warn,
    "--sf-warn-border": dark ? "rgba(255, 204, 77, 0.45)" : "#FCD77F",
    "--sf-danger": danger,
    "--sf-danger-soft": soft.danger,
    "--sf-danger-border": dark ? "rgba(255, 122, 107, 0.45)" : "#FDA29B",
    "--sf-shadow-sm": dark ? "0 1px 2px rgba(0, 0, 0, 0.35)" : "0 1px 2px rgba(16, 27, 51, 0.06)",
    "--sf-shadow-md": dark ? "0 10px 28px rgba(0, 0, 0, 0.45)" : "0 12px 30px rgba(16, 27, 51, 0.10)",
    "--atelier-base": bg,
    "--atelier-paper": surface,
    "--atelier-ink": tokens.ink,
    "--atelier-muted": tokens.ink2,
    "--atelier-accent": accentText,
    "--atelier-line": tokens.border,
  };

  const extras: Record<string, string> = {
    "--fld-bg": bg,
    "--fld-surface": surface,
    "--fld-paper": surface,
    "--fld-paper-warm": dark ? mixOpaque("#5BA0FF", 7, surface) : "#F5F8FF",
    "--fld-subtle": dark ? "#182846" : "#EAF1FF",
    "--fld-ink": tokens.ink,
    "--fld-ink-2": tokens.ink2,
    "--fld-ink-3": ink3,
    "--fld-line": dark ? "#2D4370" : "#C7DAF8",
    "--fld-hairline": dark ? "#1E315A" : "#DCE8FB",
    "--fld-blue": accentText,
    "--fld-blue-soft": soft.blue,
    "--fld-blue-line": dark ? "rgba(91,160,255,0.50)" : "#9DBDF7",
    "--fld-coral": coral,
    "--fld-coral-soft": soft.coral,
    "--fld-gold": gold,
    "--fld-gold-soft": soft.gold,
    "--fld-gold-line": dark ? "rgba(255,204,77,0.45)" : "#F2C14E",
    "--fld-emerald": emerald,
    "--fld-emerald-soft": soft.emerald,
    "--fld-violet": violet,
    "--fld-violet-soft": soft.violet,
    "--fld-mat": dark ? "#1A2A4A" : "#EEF4FF",
    "--fld-mat-line": dark ? "#2D4370" : "#D5E3FA",
    "--fld-shadow": dark ? "0 12px 30px rgba(0, 0, 0, 0.45)" : "0 12px 30px rgba(16, 27, 51, 0.10)",
    "--fld-shadow-sm": dark ? "0 2px 8px rgba(0, 0, 0, 0.35)" : "0 3px 10px rgba(16, 27, 51, 0.07)",
    "--fld-primary": dark ? "#1E6BFF" : "#0B63F6",
    "--fld-primary-fg": "#FFFFFF",
    "--fld-primary-hover": dark ? "#1758D6" : "#004FDB",
    "--fld-on-gold": gold,
    "--fld-on-ok": ok,
    "--fld-on-danger": danger,
    "--fld-focus": accentText,
  };

  return { ...base, ...overrides, ...extras, colorScheme: mode } as CSSProperties;
}

/**
 * Local `--fld-*` aliases that only reference shared `--sf-*` tokens produced by
 * `tokensToCssVars` / theme-store resolution. Zero hex / rgb / fixed brand
 * fallbacks (`#0B63F6` / `#0956D6`) and no `--folio-fibre` override.
 */
const FIELD_TOKEN_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  "--fld-bg": "var(--sf-bg)",
  "--fld-surface": "var(--sf-surface)",
  "--fld-paper": "var(--sf-surface)",
  "--fld-paper-warm": "var(--sf-surface-subtle)",
  "--fld-subtle": "var(--sf-surface-subtle)",
  "--fld-mat": "var(--sf-surface-well)",
  "--fld-mat-line": "var(--sf-hairline)",
  "--fld-ink": "var(--sf-ink)",
  "--fld-ink-2": "var(--sf-ink-2)",
  "--fld-ink-3": "var(--sf-ink-3)",
  "--fld-line": "var(--sf-border-strong)",
  "--fld-hairline": "var(--sf-hairline)",
  "--fld-blue": "var(--sf-accent)",
  "--fld-blue-soft": "var(--sf-accent-soft)",
  "--fld-blue-line": "var(--sf-accent-border)",
  "--fld-primary": "var(--sf-btn-primary-bg)",
  "--fld-primary-fg": "var(--sf-btn-primary-fg)",
  "--fld-primary-hover": "var(--sf-btn-primary-hover-bg)",
  "--fld-focus": "var(--sf-focus-ring)",
  "--fld-coral": "var(--sf-danger)",
  "--fld-coral-soft": "var(--sf-danger-soft)",
  "--fld-on-danger": "var(--sf-danger)",
  "--fld-gold": "var(--sf-warn)",
  "--fld-gold-soft": "var(--sf-warn-soft)",
  "--fld-gold-line": "var(--sf-warn-border)",
  "--fld-on-gold": "var(--sf-warn)",
  "--fld-emerald": "var(--sf-ok)",
  "--fld-emerald-soft": "var(--sf-ok-soft)",
  "--fld-on-ok": "var(--sf-ok)",
  "--fld-violet": "var(--sf-accent-2)",
  "--fld-violet-soft": "var(--sf-accent-soft)",
  "--fld-shadow": "var(--sf-shadow-md)",
  "--fld-shadow-sm": "var(--sf-shadow-sm)",
});

/** Only local `--fld-*` aliases (all pointing to shared `--sf-*` tokens). */
export function fieldAliasVars(): CSSProperties {
  return { ...FIELD_TOKEN_ALIASES } as CSSProperties;
}

/**
 * Field vars built from a real `ThemeTokens` (theme-store resolved, including
 * session-only preview or saved palette and paperGrain). Global `--sf-*` tokens
 * and `--folio-fibre` are emitted as provided by `tokensToCssVars` — never
 * replaced by fixed brand overrides — and local `--fld-*` aliases map to them.
 * `backgroundImage: "var(--folio-fibre)"` lets the page root (and the portaled
 * title-switcher menu inheriting `rootStyle`) paint paperGrain directly.
 */
export function fieldTokensVars(tokens: ThemeTokens): CSSProperties {
  return {
    ...tokensToCssVars(tokens, "warroom"),
    ...FIELD_TOKEN_ALIASES,
    backgroundImage: "var(--folio-fibre)",
    colorScheme: tokens.dark ? "dark" : "light",
  } as CSSProperties;
}
