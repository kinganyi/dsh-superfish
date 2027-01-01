/**
 * Production mount wrapper for the One Self home page (`<HomeView>`).
 *
 * PM mounts this single component from `src/client/index.tsx` (client shell entry). It pins
 * the production API prefix and the owner-approved final portrait asset map from the shared
 * manifest, and exposes plain navigation callbacks without importing any host code.
 */
import type { ReactElement } from "react";
import { HomeView, type HomeViewProps } from "./HomeView.tsx";
import { FINAL_HOME_BG_URL, FINAL_PORTRAIT_ASSET_MAP } from "./portrait/assets/manifest.ts";
import { DEFAULT_API_BASE } from "../types.ts";

export interface OneSelfHomeProductionProps extends Omit<HomeViewProps, "apiBase" | "portraitAssetMap"> {
  /** 生产 API 前缀，缺省为 `/superfish/api/v3`。 */
  readonly apiBase?: string;
  /** 立绘 URL 映射，缺省为 owner 定稿的 manifest 常量（绝不手写 /sample 路径）。 */
  readonly portraitAssetMap?: Record<string, string>;
  /** 宿主跳转回调（可选）：打开项目成果台。 */
  readonly onOpenProject?: (projectKey: string, krHint?: string) => void;
  /** @deprecated 引导入口已迁至主壳 Star 左侧（OnboardingGuideEntry），本组件不再渲染任何「身份与状态」引导按钮。 */
  readonly showOnboardingEntry?: boolean;
}

export function OneSelfHomeProduction(props: OneSelfHomeProductionProps): ReactElement {
  const {
    apiBase = DEFAULT_API_BASE,
    portraitAssetMap = FINAL_PORTRAIT_ASSET_MAP,
    onOpenProject,
    showOnboardingEntry: _ignoredShowOnboardingEntry,
    onboarding: _ignoredOnboarding,
    onOpenProjectResult,
    heroBackgroundUrl = FINAL_HOME_BG_URL,
    heroPortraitOverlay = true,
    ...rest
  } = props;
  void _ignoredShowOnboardingEntry;
  void _ignoredOnboarding;
  return (
    <div data-testid="one-self-home-production">
      <HomeView
        {...rest}
        apiBase={apiBase}
        portraitAssetMap={portraitAssetMap}
        onOpenProjectResult={onOpenProjectResult ?? (onOpenProject ? (key, hint) => onOpenProject(key, hint) : undefined)}
        heroBackgroundUrl={heroBackgroundUrl}
        heroPortraitOverlay={heroPortraitOverlay}
      />
    </div>
  );
}
