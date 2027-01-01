/**
 * Settings Group 4: Appearance & Light Touchpoints (`src/client/pages/settings/PrefsSection.tsx`).
 *
 * - 界面主题：跟随 DSH / 浅色 / 深色，走统一 SfTabs + 真实保存接口。
 * - 界面字号：消费唯一字号真源 `typography-tokens`（useTypographySize / setTypographySize），
 *   四档 15/16/18/20px，写入本机偏好后同窗立即生效，不产生新的全局状态。
 * - 界面主题后提供「自定义主题」入口（IN-2026-12-31-026）：在晴海基础上自由编辑亮色/暗色 8 槽色值，
 *   实时预览、对比度仅提醒不阻塞保存；旧 5 套预设不再恢复，旧存储不删、不新增预设。
 */
import { useState, type ReactNode } from "react";
import { savePreferences, THEME_ORDER, THEME_LABEL } from "../../preferences.ts";
import { type SettingsOverviewDto } from "../../api.ts";
import type { ThemeMode } from "../../theme.ts";
import { setOrbVisible, useOrbVisible } from "../../agent/overlay/orbVisibility.ts";
import { SfButton } from "../../components/ui/SfButton.tsx";
import { SfSwitch } from "../../components/ui/SfSwitch.tsx";
import { SfTabs, type SfTabItem } from "../../components/ui/SfTabs.tsx";
import {
  DEFAULT_TYPOGRAPHY_SIZE,
  TYPOGRAPHY_SIZES,
  setTypographySize,
  useTypographySize,
  type TypographySize,
} from "../../typography-tokens.ts";
import { LoadingTipsSection } from "./LoadingTipsSection.tsx";
import { CustomThemeEditor } from "./CustomThemeEditor.tsx";

export interface PrefsSectionProps {
  readonly prefs: SettingsOverviewDto["prefs"] | null;
  readonly themeMode: ThemeMode;
  readonly onThemeModeChange: (mode: ThemeMode) => void;
  readonly onReload: () => Promise<void>;
  readonly onError: (err: { readonly code: string; readonly message: string } | null) => void;
  readonly onNotice: (msg: string | null) => void;
}

const FONT_SIZE_LABEL: Readonly<Record<TypographySize, string>> = {
  15: "标准 15px",
  16: "舒适 16px",
  18: "大号 18px",
  20: "特大 20px",
};

export function PrefsSection(props: PrefsSectionProps): ReactNode {
  const [busy, setBusy] = useState(false);
  const orbVisible = useOrbVisible();
  const fontSize = useTypographySize();

  const savePrefs = async (patch: Partial<SettingsOverviewDto["prefs"]>): Promise<void> => {
    setBusy(true);
    props.onError(null);
    const res = await savePreferences(patch);
    setBusy(false);
    if (!res.ok) {
      props.onError({ code: res.code, message: res.message });
      return;
    }
    if (patch.themeMode) props.onThemeModeChange(patch.themeMode);
    props.onNotice("偏好设置已保存。");
    await props.onReload();
  };

  const themeTabs: readonly SfTabItem[] = THEME_ORDER.map((mode) => ({
    id: mode,
    label: THEME_LABEL[mode],
    disabled: busy,
  }));

  const sizeTabs: readonly SfTabItem[] = TYPOGRAPHY_SIZES.map((size) => ({
    id: String(size),
    label: FONT_SIZE_LABEL[size],
  }));

  const chooseSize = (id: string): void => {
    const next = TYPOGRAPHY_SIZES.find((size) => String(size) === id);
    if (next === undefined || next === fontSize) return;
    setTypographySize(next);
    props.onError(null);
    props.onNotice(`界面字号已切换为「${FONT_SIZE_LABEL[next]}」。`);
  };

  return (
    <>
      <div data-sf-cap="prefs.edit" className="sf-pref-list">
        <div className="sf-pref-row" data-setting-anchor="prefs-theme">
          <div className="sf-pref-copy">
            <strong className="sf-pref-title">界面主题</strong>
            <p className="sf-pref-desc">选择「跟随 DSH」后，界面会随 DSH 外观切换。</p>
          </div>
          <div className="sf-pref-control">
            <SfTabs
              tabs={themeTabs}
              activeId={props.themeMode}
              onChange={(id) => {
                const mode = THEME_ORDER.find((item) => item === id);
                if (mode && mode !== props.themeMode) void savePrefs({ themeMode: mode });
              }}
              variant="pill"
              ariaLabel="界面主题"
            />
          </div>
        </div>

        <CustomThemeEditor
          prefs={props.prefs}
          onReload={props.onReload}
          onError={props.onError}
          onNotice={props.onNotice}
        />

        <div className="sf-pref-row" data-setting-anchor="prefs-font-size">
          <div className="sf-pref-copy">
            <strong className="sf-pref-title">界面字号</strong>
            <p className="sf-pref-desc">
              调整超级肥鱼面板与弹窗里的文字大小，不影响 DSH 会话文字；最小 15px。
            </p>
          </div>
          <div className="sf-pref-control">
            <SfTabs
              tabs={sizeTabs}
              activeId={String(fontSize)}
              onChange={chooseSize}
              variant="pill"
              ariaLabel="界面字号"
            />
            {fontSize !== DEFAULT_TYPOGRAPHY_SIZE && (
              <SfButton
                size="sm"
                variant="ghost"
                onClick={() => {
                  setTypographySize(DEFAULT_TYPOGRAPHY_SIZE);
                  props.onNotice(`界面字号已恢复为「${FONT_SIZE_LABEL[DEFAULT_TYPOGRAPHY_SIZE]}」。`);
                }}
              >
                恢复默认
              </SfButton>
            )}
          </div>
        </div>

        <div className="sf-pref-row" data-setting-anchor="prefs-quiet">
          <SfSwitch
            checked={!!props.prefs?.quietMode}
            onChange={(next) => void savePrefs({ quietMode: next })}
            disabled={busy}
            label="免打扰模式"
            description="开启后只保留导航角标提示，减少打扰。"
          />
        </div>

        <div className="sf-pref-row" data-setting-anchor="prefs-auto-answer">
          <SfSwitch
            checked={!!props.prefs?.autoAnswerQuestions}
            onChange={(next) => void savePrefs({ autoAnswerQuestions: next })}
            disabled={busy}
            label="自动代答"
            description="在普通对话中按已采纳的偏好自动回答；分组内的问题仍交给负责人。"
          />
        </div>

        <div className="sf-pref-row" data-setting-anchor="prefs-companion-orb">
          <SfSwitch
            checked={orbVisible}
            onChange={(next) => {
              setOrbVisible(next);
              props.onNotice("随身球显示偏好已更新。");
            }}
            label="随身模式悬浮球"
            description="默认不显示随身球；开启后会在屏幕角落显示随身助手圆钮，不需要时可随时在此关闭。"
          />
        </div>
      </div>
      <LoadingTipsSection onNotice={props.onNotice} onError={props.onError} />
    </>
  );
}
