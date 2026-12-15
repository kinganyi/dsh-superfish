/**
 * Settings Group 4: Appearance & Light Touchpoints (`src/client/pages/settings/PrefsSection.tsx`).
 */
import { useState, type ReactNode } from "react";
import { fetchSuperfish, jsonRequestInit, type SettingsOverviewDto } from "../../api.ts";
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
    const res = await fetchSuperfish<{ readonly saved: boolean }>(
      "/settings/prefs",
      jsonRequestInit({ ...patch, actor: "owner" }),
    );
    setBusy(false);
    if (!res.ok) {
      props.onError({ code: res.code, message: res.message });
      return;
    }
    if (patch.themeMode) props.onThemeModeChange(patch.themeMode);
    props.onNotice("偏好设置已保存到本地控制库。");
    await props.onReload();
  };

  return (
    <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
        <div>
          <strong style={{ fontSize: 15 }}>界面主题</strong>
          <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
            跟随宿主时，DSH 切换外观后这里会同步更新。
          </div>
        </div>
        <div style={{ display: "flex", gap: 6 }}>
          {(["auto", "light", "dark"] as const).map((m) => (
            <button
              key={m}
              aria-pressed={props.themeMode===m}
              type="button"
              className={`sf-btn ${props.themeMode === m ? "sf-btn-primary" : ""}`}
              disabled={busy}
              onClick={() => void savePrefs({ themeMode: m })}
            >
              <i className="sf-mode" data-mode={m}/>{m === "auto" ? "跟随宿主" : m === "light" ? "浅色" : "深色"}
            </button>
          ))}
        </div>
      </div>

      <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 14, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
        <div>
          <strong style={{ fontSize: 15 }}>静默免打扰模式</strong>
          <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
            开启后仅保留导航角标提示，减少工作过程中的主动打断。
          </div>
        </div>
        <button
          type="button"
          className="sf-switch" role="switch" aria-checked={!!props.prefs?.quietMode} aria-label="静默免打扰"
          disabled={busy}
          onClick={() => void savePrefs({ quietMode: !props.prefs?.quietMode })}
        >
          {props.prefs?.quietMode ? "已开启" : "已关闭"}
        </button>
      </div>

      <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 14, display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
        <div>
          <strong style={{ fontSize: 15 }}>基于个人偏好的自动代答（非工作线通用会话）</strong>
          <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
            仅在明确匹配已采纳且对 AI 可见的个人偏好或长期规则时自动代答。项目工作线内的 BOT 提问优先交给负责人。
          </div>
        </div>
        <button
          type="button"
          className="sf-switch" role="switch" aria-checked={!!props.prefs?.autoAnswerQuestions} aria-label="基于个人偏好的自动代答"
          disabled={busy}
          onClick={() => void savePrefs({ autoAnswerQuestions: !props.prefs?.autoAnswerQuestions })}
        >
          {props.prefs?.autoAnswerQuestions ? "已开启" : "默认关闭"}
        </button>
      </div>
    </div>
  );
}
