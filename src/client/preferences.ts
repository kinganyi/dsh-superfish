import { fetchSuperfish, jsonRequestInit, type SettingsOverviewDto } from "./api.ts";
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
