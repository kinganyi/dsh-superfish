import { createContext, useContext, useEffect, useMemo, type ReactNode } from "react";
import { resolvePalette, type ThemeMode } from "../../theme.ts";
import { useSwrSuperfish } from "../../hooks/useSwrSuperfish.ts";
import type { SettingsOverviewDto } from "../../api.ts";
import {
  applyThemeMode,
  hydrateThemeFromOverview,
  useThemeStore,
} from "../../theme-store.ts";

const Appearance = createContext<{ mode: ThemeMode; setMode: (mode: ThemeMode) => void } | null>(null);
export const useAppearance = () => useContext(Appearance);

export interface AppearanceProviderProps {
  readonly children: ReactNode;
  /**
   * 受控主题模式（外层 App 作为单一来源传入）。省略时保持原行为：
   * 自己通过 `/settings/overview` 水合并维护本地选择。
   */
  readonly mode?: ThemeMode;
  readonly onModeChange?: (mode: ThemeMode) => void;
}

export function AppearanceProvider(props: AppearanceProviderProps) {
  const controlled = props.mode !== undefined;
  const { data } = useSwrSuperfish<SettingsOverviewDto>("/settings/overview", {
    enabled: !controlled,
    staleTimeMs: 30_000,
  });
  useEffect(() => {
    if (!controlled && data?.prefs) hydrateThemeFromOverview(data.prefs);
  }, [controlled, data?.prefs]);
  useEffect(() => {
    if (controlled && props.mode) applyThemeMode(props.mode);
  }, [controlled, props.mode]);
  const snapshot = useThemeStore();
  const mode = props.mode ?? snapshot.themeMode;
  const setModeValue = (next: ThemeMode) => {
    if (controlled) {
      props.onModeChange?.(next);
      return;
    }
    applyThemeMode(next);
  };
  return <Appearance.Provider value={{ mode, setMode: setModeValue }}>{props.children}</Appearance.Provider>;
}

export function usePalette() {
  const appearance = useAppearance();
  const snapshot = useThemeStore();
  const active = snapshot.previewPref ?? snapshot.pref;
  const mode = appearance?.mode ?? snapshot.themeMode;
  return useMemo(
    () => resolvePalette(mode, snapshot.hostDark, active),
    [mode, snapshot.hostDark, active],
  );
}
