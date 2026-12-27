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
import { OnboardingProductionEntry } from "../../onboarding/OnboardingProductionEntry.tsx";

export interface OneSelfHomeProductionProps extends Omit<HomeViewProps, "apiBase" | "portraitAssetMap"> {
  /** 生产 API 前缀，缺省为 `/superfish/api/v3`。 */
  readonly apiBase?: string;
  /** 立绘 URL 映射，缺省为 owner 定稿的 manifest 常量（绝不手写 /sample 路径）。 */
  readonly portraitAssetMap?: Record<string, string>;
  /** 宿主跳转回调（可选）：打开项目成果台。 */
  readonly onOpenProject?: (projectKey: string, krHint?: string) => void;
  /** 是否在主页顶部显示「一键初始化 / 目录初建」生产入口（默认显示）。 */
  readonly showOnboardingEntry?: boolean;
}

export function OneSelfHomeProduction(props: OneSelfHomeProductionProps): ReactElement {
  const {
    apiBase = DEFAULT_API_BASE,
    portraitAssetMap = FINAL_PORTRAIT_ASSET_MAP,
    onOpenProject,
    showOnboardingEntry = true,
    onOpenProjectResult,
    heroBackgroundUrl = FINAL_HOME_BG_URL,
    heroPortraitOverlay = true,
    ...rest
  } = props;
  return (
    <div data-testid="one-self-home-production">
      {showOnboardingEntry ? (
        <OnboardingProductionEntry apiBase={apiBase} onOpenProject={onOpenProject} onOpenSession={rest.onOpenSession} />
      ) : null}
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
