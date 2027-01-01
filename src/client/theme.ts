import { feedback } from "./styles/feedback.ts";
import { controls } from "./styles/controls.ts";
import { frame } from "./styles/frame.ts";
import type { CSSProperties } from "react";
import { getTypographySize, typographyCssVars } from "./typography-tokens.ts";
import {
  DEFAULT_THEME_PALETTE,
  deriveTheme,
  effectiveSlots,
  resolveThemePalette,
  themeVarsFromTokens,
  type PaletteMode,
  type PaletteSlots,
  type ThemePalettePref,
  type ThemeTokens,
  type ZoneId,
} from "../shared/theme-colors.ts";

export type { ThemeTokens, ZoneId, ZoneAccent } from "../shared/theme-colors.ts";

export type ThemeMode = "auto" | "light" | "dark";

const PURE_LIGHT_TOKENS = deriveTheme(
  effectiveSlots(DEFAULT_THEME_PALETTE, "light"),
  "light",
  0,
).tokens;
const PURE_DARK_TOKENS = deriveTheme(
  effectiveSlots(DEFAULT_THEME_PALETTE, "dark"),
  "dark",
  0,
).tokens;

/** Default theme (DEFAULT_THEME_PALETTE) resolved light tokens; frozen identity anchor for default mode. */
export const LIGHT_TOKENS: ThemeTokens = Object.freeze(PURE_LIGHT_TOKENS);
/** Default theme (DEFAULT_THEME_PALETTE) resolved dark tokens; frozen identity anchor for default mode. */
export const DARK_TOKENS: ThemeTokens = Object.freeze(PURE_DARK_TOKENS);

export const ZONE_LABELS: Readonly<Record<ZoneId, string>> = Object.freeze({
  warroom: "项目跟进",
  brain: "知识记忆",
  beings: "BOT角色",
  evolution: "进化",
  system: "设置",
});

export function detectDshDarkMode(): boolean {
  if (typeof document === "undefined") return false;
  if (document.body?.hasAttribute("data-ds-dark-theme")) return true;
  const docEl = document.documentElement;
  const themeSource = docEl?.getAttribute("data-ds-theme-source");
  if (themeSource === "light") return false;
  if (themeSource === "dark") return true;
  const colorScheme = docEl?.style?.colorScheme;
  if (colorScheme === "light") return false;
  if (colorScheme === "dark") return true;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  }
  return false;
}

/**
 * Resolve the concrete token set for a mode. When no preference is given (pref == null), the frozen LIGHT_TOKENS / DARK_TOKENS default palette
 * reference is returned so identity checks stay valid. Legacy named presets
 * (pure/warm/contrast/sea/amber) are retired at render time and resolve to the
 * current brand default; explicit custom palettes keep their overrides on top
 * of the current brand slots. Light/dark selection is always honoured.
 */
export function resolvePalette(
  mode: ThemeMode,
  hostDark: boolean,
  pref?: ThemePalettePref | null,
): ThemeTokens {
  const dark = mode === "dark" || (mode === "auto" && hostDark);
  const paletteMode: PaletteMode = dark ? "dark" : "light";
  if (pref == null) return dark ? DARK_TOKENS : LIGHT_TOKENS;
  const resolved = resolveThemePalette(pref);
  return deriveTheme(
    effectiveSlots(resolved, paletteMode),
    paletteMode,
    resolved.paperGrain,
  ).tokens;
}

/**
 * Full set of `--sf-*`, `--atelier-*`, `--sfr-*`, geometry and typography
 * variables for a token set. Typography roles come from the single local
 * preference source so shell roots and every portal stay in sync.
 */
export function tokensToCssVars(tokens: ThemeTokens, zone: ZoneId = "warroom"): CSSProperties {
  return {
    ...themeVarsFromTokens(tokens, zone),
    ...typographyCssVars(getTypographySize()),
  } as unknown as CSSProperties;
}

export {
  TYPOGRAPHY_SIZES,
  DEFAULT_TYPOGRAPHY_SIZE,
  TYPOGRAPHY_STORAGE_KEY,
  TYPOGRAPHY_SCALES,
  isTypographySize,
  normalizeTypographySize,
  typographyRolesFor,
  typographyCssVars,
  getTypographySize,
  setTypographySize,
  useTypographySize,
  subscribeTypographySize,
  resetTypographySizeForTests,
  type TypographySize,
  type TypographyRole,
  type TypographyRoleTokens,
  type TypographyScale,
} from "./typography-tokens.ts";

export const SCOPED_PANEL_CSS = [controls, frame, feedback].join("\n");
