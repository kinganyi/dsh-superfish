/**
 * Settings Group 4: Appearance & Light Touchpoints (`src/client/pages/settings/PrefsSection.tsx`).
 */
import { useState, type ReactNode } from "react";
import { savePreferences, THEME_ORDER, THEME_LABEL } from "../../preferences.ts";
import { type SettingsOverviewDto } from "../../api.ts";
import type { ThemeMode } from "../../theme.ts";

export interface PrefsSectionProps {
  readonly prefs: SettingsOverviewDto["prefs"] | null;
  readonly themeMode: ThemeMode;
  readonly onThemeModeChange: (mode: ThemeMode) => void;
  readonly onReload: () => Promise<void>;
  readonly onError: (err: { readonly code: string; readonly message: string } | null) => void;
  readonly onNotice: (msg: string | null) => void;
}

export function PrefsSection(props: PrefsSectionProps): ReactNode {
  const [busy, setBusy] = useState(false);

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

  return (
    <div data-sf-cap="prefs.edit" className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
        <div>
          <strong style={{ fontSize: 15 }}>界面主题</strong>
          <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
            选择「跟随 DSH」后，界面会随 DSH 外观切换。
          </div>
        </div>
        <div style={{ display: "flex", gap: 6 }}>
          {THEME_ORDER.map((m) => (
            <button
              key={m}
              aria-pressed={props.themeMode===m}
              type="button"
              className={`sf-btn ${props.themeMode === m ? "sf-btn-primary" : ""}`}
              disabled={busy}
              onClick={() => void savePrefs({ themeMode: m })}
            >
              <i className="sf-mode" data-mode={m}/>{THEME_LABEL[m]}
            </button>
          ))}
        </div>
      </div>

      <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 14, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
        <div>
          <strong style={{ fontSize: 15 }}>免打扰模式</strong>
          <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
            开启后只保留导航角标提示，减少打扰。
          </div>
        </div>
        <button
          type="button"
          className="sf-switch" role="switch" aria-checked={!!props.prefs?.quietMode} aria-label="免打扰模式"
          disabled={busy}
          onClick={() => void savePrefs({ quietMode: !props.prefs?.quietMode })}
        >
          {props.prefs?.quietMode ? "已开启" : "已关闭"}
        </button>
      </div>

      <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 14, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
        <div>
          <strong style={{ fontSize: 15 }}>自动代答</strong>
          <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
            在普通对话中按已采纳的偏好自动回答；工作线内的问题仍交给负责人。
          </div>
        </div>
        <button
          type="button"
          className="sf-switch" role="switch" aria-checked={!!props.prefs?.autoAnswerQuestions} aria-label="自动代答"
          disabled={busy}
          onClick={() => void savePrefs({ autoAnswerQuestions: !props.prefs?.autoAnswerQuestions })}
        >
          {props.prefs?.autoAnswerQuestions ? "已开启" : "已关闭"}
        </button>
      </div>
    </div>
  );
}
