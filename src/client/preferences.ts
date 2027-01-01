import {
  fetchSuperfish,
  jsonRequestInit,
  type SettingsOverviewDto,
  type ThemeColorsResponseDto,
} from "./api.ts";
import type { ThemePalettePref } from "../shared/theme-colors.ts";
import type { ThemeMode } from "./theme.ts";

export const THEME_ORDER: readonly ThemeMode[] = ["auto", "light", "dark"];
export const THEME_LABEL: Readonly<Record<ThemeMode, string>> = {
  auto: "跟随 DSH",
  light: "浅色",
  dark: "深色",
};

export function savePreferences(patch: Partial<SettingsOverviewDto["prefs"]>) {
  return fetchSuperfish<{ readonly saved: boolean }>("/settings/prefs", jsonRequestInit({ ...patch, actor: "owner" }));
}

export function saveThemeColors(pref: ThemePalettePref) {
  return fetchSuperfish<ThemeColorsResponseDto>(
    "/settings/theme-colors",
    jsonRequestInit({ ...pref, actor: "owner" }),
  );
}

export function resetThemeColors(mode: "light" | "dark" | "all") {
  return fetchSuperfish<ThemeColorsResponseDto>(
    "/settings/theme-colors/reset",
    jsonRequestInit({ mode, actor: "owner" }),
  );
}
