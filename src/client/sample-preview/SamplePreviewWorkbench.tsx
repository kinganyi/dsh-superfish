/**
 * SuperFish 3.0 Gate-Sample 预览工作台 — main-panel root entry for the isolated preview.
 *
 * Four tabs: 她 · 主页 / 成果审片与验收台 / 侧栏推进副驾与转发 / 冷启动与美术拍板.
 * Every button is a real controlled action: it mounts the real sample component with the
 * real `/superfish/api/v3` apiBase and opens its real dialogs (no inert demo buttons).
 * The workbench only exists for the local preview; the classic SuperFish panel is one click
 * away (`切回经典界面`) and stays fully intact.
 */
import { useCallback, useEffect, useState, type CSSProperties, type ReactElement } from "react";
import { HomeView } from "../agent/home/HomeView.tsx";
import { CompanionOrb } from "../agent/overlay/CompanionOrb.tsx";
import { apiGet, apiPost } from "../agent/api.ts";
import { ProjectResultsPage } from "../pages/projects-v3/ProjectResultsPage.tsx";
import { DELIVERY_THEME_PRESETS } from "../delivery/styles.ts";
import type { VisualPresetKey } from "../delivery/types.ts";
import { SteeringPanel } from "../steering/SteeringPanel.tsx";
import { ContextCard } from "../surface-dsh/ContextCard.tsx";
import { BatchRuntimeDialog } from "../surface-dsh/BatchRuntimeDialog.tsx";
import { SAMPLE2_DEFAULT_CONTEXT_CARD, SAMPLE2_DEFAULT_RUNTIME_OPTIONS } from "../surface-dsh/sample2-defaults.ts";
import { ForwardDialog } from "../forward/ForwardDialog.tsx";
import { QuickCreateBotModal } from "../bots/QuickCreateBotModal.tsx";
import { RuntimePicker } from "../runtime-picker/RuntimePicker.tsx";
import { OnboardingWizard } from "../onboarding/OnboardingWizard.tsx";
import { DirectoryIngestModal, IngestProgressCard } from "../onboarding/IngestProgressCard.tsx";
import {
  FINAL_HOME_BG_URL,
  FINAL_LOGO_URL,
  FINAL_ONBOARDING_ILLUSTRATION_URL,
  FINAL_PORTRAIT_ASSET_MAP,
} from "../agent/home/portrait/assets/manifest.ts";

export interface SamplePreviewWorkbenchProps {
  readonly openSession?: (sessionId: string) => void;
  readonly onSwitchClassic?: () => void;
}

type WorkbenchTab = "home" | "results" | "steering" | "onboarding";

const API_BASE = "/superfish/api/v3";

const WORKBENCH_TABS: ReadonlyArray<{ readonly key: WorkbenchTab; readonly label: string }> = [
  { key: "home", label: "她 · 主页" },
  { key: "results", label: "成果审片与验收台" },
  { key: "steering", label: "侧栏推进副驾与转发" },
  { key: "onboarding", label: "冷启动与美术拍板" },
];

const WORKBENCH_CSS = `
.sfpv-root { min-height: 100%; box-sizing: border-box; padding-bottom: 48px; font-family: "Segoe UI", "Microsoft YaHei", system-ui, sans-serif; }
.sfpv-root *, .sfpv-root *::before, .sfpv-root *::after { box-sizing: border-box; }
.sfpv-topbar { display: flex; align-items: center; gap: 14px; padding: 12px 22px; border-bottom: 1px solid var(--sfpv-border); position: sticky; top: 0; z-index: 30; }
.sfpv-brand-title { font-size: 19px; font-weight: 700; letter-spacing: 0.01em; }
.sfpv-brand-sub { font-size: 12px; margin-top: 2px; }
.sfpv-topbar-right { margin-left: auto; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.sfpv-badge { border-radius: 999px; padding: 4px 12px; font-size: 12px; white-space: nowrap; }
.sfpv-btn { border-radius: 8px; padding: 5px 12px; font-size: 13px; cursor: pointer; border: 1px solid var(--sfpv-border); background: var(--sfpv-panel); color: var(--sfpv-ink); }
.sfpv-btn:hover { border-color: var(--sfpv-accent); }
.sfpv-btn[aria-pressed="true"] { border-color: var(--sfpv-accent); background: var(--sfpv-accent-soft); color: var(--sfpv-accent); font-weight: 600; }
.sfpv-nav { display: flex; gap: 8px; padding: 12px 22px 0; flex-wrap: wrap; }
.sfpv-nav-btn { border-radius: 10px 10px 0 0; padding: 10px 18px; font-size: 14px; font-weight: 600; cursor: pointer; border: 1px solid transparent; border-bottom: 2px solid transparent; background: transparent; color: var(--sfpv-muted); }
.sfpv-nav-btn[aria-selected="true"] { color: var(--sfpv-accent); border-color: var(--sfpv-border); border-bottom-color: var(--sfpv-accent); background: var(--sfpv-panel); }
.sfpv-main { padding: 16px 22px 0; }
.sfpv-card { border: 1px solid var(--sfpv-border); border-radius: 14px; background: var(--sfpv-panel); padding: 16px 18px; margin-top: 16px; }
.sfpv-card-title { font-size: 15px; font-weight: 700; margin: 0 0 6px; }
.sfpv-muted { font-size: 12px; color: var(--sfpv-muted); }
.sfpv-row { display: flex; gap: 16px; align-items: flex-start; }
.sfpv-rail { width: 380px; max-width: 100%; flex: 0 0 380px; border: 1px solid var(--sfpv-border); border-radius: 16px; padding: 12px; background: var(--sfpv-panel); }
.sfpv-rail-label { font-size: 12px; font-weight: 700; color: var(--sfpv-muted); margin-bottom: 8px; }
.sfpv-stack { display: flex; flex-direction: column; gap: 10px; }
.sfpv-art-grid { display: flex; gap: 18px; flex-wrap: wrap; }
.sfpv-art-tile { border: 1px solid var(--sfpv-border); border-radius: 12px; padding: 10px; display: flex; flex-direction: column; gap: 8px; align-items: flex-start; }
.sfpv-art-tile img { display: block; width: 220px; height: 220px; object-fit: contain; border-radius: 10px; }
.sfpv-note-area { width: 100%; max-width: 520px; min-height: 54px; border-radius: 8px; border: 1px solid var(--sfpv-border); background: var(--sfpv-panel); color: var(--sfpv-ink); padding: 8px; font: inherit; }
.sfpv-orb-box { position: relative; height: 540px; border: 1px dashed var(--sfpv-border); border-radius: 12px; overflow: hidden; }
.sfpv-s2-skin button { border-radius: 8px; border: 1px solid var(--sfpv-border); background: var(--sfpv-panel); color: var(--sfpv-ink); padding: 5px 11px; font-size: 12.5px; font-family: inherit; cursor: pointer; white-space: nowrap; transition: border-color 0.15s ease, background 0.15s ease; }
.sfpv-s2-skin button:hover { border-color: var(--sfpv-accent); background: var(--sfpv-accent-soft); }
.sfpv-s2-skin textarea, .sfpv-s2-skin input, .sfpv-s2-skin select { border-radius: 8px; border: 1px solid var(--sfpv-border); background: var(--sfpv-panel); color: var(--sfpv-ink); font-family: inherit; font-size: 13px; padding: 6px 9px; box-sizing: border-box; }
.sfpv-s2-skin textarea:focus, .sfpv-s2-skin input:focus, .sfpv-s2-skin select:focus { outline: 2px solid var(--sfpv-accent-soft); border-color: var(--sfpv-accent); }
.sfpv-s2-skin { font-size: 13px; line-height: 1.55; }
`;

interface ThemeTokens {
  readonly bg: string;
  readonly panel: string;
  readonly ink: string;
  readonly muted: string;
  readonly border: string;
  readonly accent: string;
  readonly accentSoft: string;
}

const LIGHT_TOKENS: ThemeTokens = {
  bg: "#f2f6fb",
  panel: "#ffffff",
  ink: "#132034",
  muted: "#5b6b82",
  border: "#d8e1ee",
  accent: "#1f4fd8",
  accentSoft: "rgba(31, 79, 216, 0.10)",
};

const DARK_TOKENS: ThemeTokens = {
  bg: "#0b1220",
  panel: "#131c2e",
  ink: "#e8eefc",
  muted: "#9fb0c8",
  border: "#2a3a54",
  accent: "#7fa8ff",
  accentSoft: "rgba(127, 168, 255, 0.16)",
};

function tokensToStyle(t: ThemeTokens): CSSProperties {
  return {
    background: t.bg,
    color: t.ink,
    ["--sfpv-bg" as string]: t.bg,
    ["--sfpv-panel" as string]: t.panel,
    ["--sfpv-ink" as string]: t.ink,
    ["--sfpv-muted" as string]: t.muted,
    ["--sfpv-border" as string]: t.border,
    ["--sfpv-accent" as string]: t.accent,
    ["--sfpv-accent-soft" as string]: t.accentSoft,
  } as CSSProperties;
}

/* ------------------------------------------------------------------ home tab */

function HomeTab(props: { readonly openSession?: (sessionId: string) => void }): ReactElement {
  return (
    <div data-testid="preview-panel-home">
      <HomeView
        apiBase={API_BASE}
        portraitAssetMap={FINAL_PORTRAIT_ASSET_MAP}
        heroBackgroundUrl={FINAL_HOME_BG_URL}
        heroPortraitOverlay={true}
        heroGreetingLine="欢迎回来，今天想先看成果，还是跟我聊聊？"
        onOpenSession={props.openSession}
      />
      <section className="sfpv-card" data-testid="companion-orb-preview">
        <h2 className="sfpv-card-title">随身短聊（随身球预览演示框）</h2>
        <p className="sfpv-muted">真机为屏幕角落悬浮球，此处默认收起不遮挡页面；点开下方随身球可展开 360×480 短聊气泡与随身记录抽屉</p>
        <div className="sfpv-orb-box">
          <CompanionOrb apiBase={API_BASE} containerMode="relative" initialDrawerOpen={false} />
        </div>
      </section>
    </div>
  );
}

/* --------------------------------------------------------------- results tab */

function ResultsTab(props: {
  readonly preset: VisualPresetKey;
  readonly onPreset: (key: VisualPresetKey) => void;
  readonly openSession?: (sessionId: string) => void;
}): ReactElement {
  const presets = Object.values(DELIVERY_THEME_PRESETS);
  return (
    <div data-testid="preview-panel-results">
      <div className="sfpv-card" style={{ marginTop: 0 }} data-testid="sample1-preset-strip">
        <div className="sfpv-card-title">样板 1 审美方向 · 风格预设（点按立即切换）</div>
        <div className="sfpv-stack" style={{ flexDirection: "row", flexWrap: "wrap" }}>
          {presets.map((p) => (
            <button
              key={p.key}
              type="button"
              className="sfpv-btn"
              data-testid={`sample1-preset-${p.key}`}
              aria-pressed={props.preset === p.key}
              onClick={() => props.onPreset(p.key)}
            >
              {p.label}
            </button>
          ))}
        </div>
        <p className="sfpv-muted">切换后成果台以所选基调重新挂载，配色与质感真实变化。</p>
      </div>
      <ProjectResultsPage
        key={props.preset}
        apiBase={API_BASE}
        visualPreset={props.preset}
        onOpenSession={props.openSession}
      />
    </div>
  );
}

/* -------------------------------------------------------------- steering tab */

const FORWARD_SAMPLE_TEXT =
  "这段分镜先按三镜头走：开场眼睛特写、牌匾由暗转亮、片尾留一个鲸尾。看完给我一句话反馈。";

function SteeringTab(props: { readonly openSession?: (sessionId: string) => void }): ReactElement {
  const [forwardOpen, setForwardOpen] = useState(false);
  const [forwardText, setForwardText] = useState(FORWARD_SAMPLE_TEXT);
  const [quickOpen, setQuickOpen] = useState(false);
  const [batchOpen, setBatchOpen] = useState(false);
  const [pickerOn, setPickerOn] = useState(false);

  return (
    <div className="sfpv-row" data-testid="preview-panel-steering">
      <div className="sfpv-rail sfpv-s2-skin" data-testid="ds-right-rail-sim">
        <div className="sfpv-rail-label">模拟 DSH 右栏（380px 预览演示框）</div>
        <div className="sfpv-stack">
          <SteeringPanel
            projectKey="proj_yanwen_ep3"
            apiBase={API_BASE}
            onOpenSourceSession={props.openSession}
          />
        </div>
        <div style={{ marginTop: 18 }}>
          <div className="sfpv-rail-label">会话上下文卡（ContextCard）</div>
          <ContextCard sessionUid="sess_writer" sessionTitle="第 3 集台词本 · 终稿" apiBase={API_BASE} />
        </div>
      </div>
      <div className="sfpv-stack" style={{ flex: 1, minWidth: 300 }}>
        <section className="sfpv-card" style={{ marginTop: 0 }} data-testid="forward-demo-bench">
          <h2 className="sfpv-card-title">一键转发与伙伴交互演示台</h2>
          <p className="sfpv-muted">右栏真实停靠与浮窗拖拽需真机 DSH 验证；此处为可见的同源组件预览。</p>
          <div className="sfpv-stack" style={{ flexDirection: "row", flexWrap: "wrap", marginTop: 10 }}>
            <button
              type="button"
              className="sfpv-btn"
              data-testid="open-forward-default"
              onClick={() => {
                setForwardText(FORWARD_SAMPLE_TEXT);
                setForwardOpen(true);
              }}
            >
              打开转发对话框（默认草稿模式）
            </button>
            <button
              type="button"
              className="sfpv-btn"
              data-testid="open-forward-selection"
              onClick={() => {
                setForwardText("【选段】老白刚写的一段 300 字分镜描述：雨夜古街，牌匾由暗转亮，镜头落到她的金瞳……");
                setForwardOpen(true);
              }}
            >
              模拟选段文本打开
            </button>
            <button type="button" className="sfpv-btn" data-testid="open-quick-create" onClick={() => setQuickOpen(true)}>
              就地新建伙伴（3 字段）
            </button>
            <button type="button" className="sfpv-btn" data-testid="open-batch-runtime" onClick={() => setBatchOpen(true)}>
              批量调整运行位置
            </button>
            <button type="button" className="sfpv-btn" data-testid="toggle-runtime-picker" aria-pressed={pickerOn} onClick={() => setPickerOn((v) => !v)}>
              运行位置选择器
            </button>
          </div>
          {pickerOn ? (
            <div className="sfpv-card" data-testid="runtime-picker-demo">
              <RuntimePicker apiBase={API_BASE} options={SAMPLE2_DEFAULT_RUNTIME_OPTIONS} idPrefix="sfpv-runtime-picker" label="设备 → Agent → 模型" />
            </div>
          ) : null}
        </section>
        <section className="sfpv-card">
          <div className="sfpv-card-title">同项目伙伴（来自种子）</div>
          <div className="sfpv-muted">
            {SAMPLE2_DEFAULT_CONTEXT_CARD.peers.map((p) => `${p.name} · ${p.deviceLabel} · ${p.agentLabel}`).join("　｜　")}
          </div>
        </section>
      </div>
      {forwardOpen ? (
        <ForwardDialog
          open={true}
          selectedText={forwardText}
          sourceLabel="言纹 · 第 3 集 / 第 3 集台词本 · 终稿"
          sourceSessionUid="sess_writer"
          apiBase={API_BASE}
          onClose={() => setForwardOpen(false)}
        />
      ) : null}
      {quickOpen ? (
        <QuickCreateBotModal
          open={true}
          onClose={() => setQuickOpen(false)}
          projectKey="proj_yanwen_ep3"
          apiBase={API_BASE}
        />
      ) : null}
      {batchOpen ? (
        <BatchRuntimeDialog
          open={true}
          onClose={() => setBatchOpen(false)}
          peers={SAMPLE2_DEFAULT_CONTEXT_CARD.peers}
          apiBase={API_BASE}
          options={SAMPLE2_DEFAULT_RUNTIME_OPTIONS}
          onApplied={() => {}}
        />
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------- onboarding tab */

type FeedbackMap = Record<string, string>;

function readFeedback(next: unknown): FeedbackMap {
  if (next !== null && typeof next === "object" && !Array.isArray(next)) {
    const out: FeedbackMap = {};
    for (const [k, v] of Object.entries(next as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  }
  return {};
}

function OnboardingTab(): ReactElement {
  const [runId, setRunId] = useState<string>("");
  const [dirModalOpen, setDirModalOpen] = useState(false);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState("");
  const [feedback, setFeedback] = useState<FeedbackMap>({});
  const [savedHint, setSavedHint] = useState("");
  const [noteDraft, setNoteDraft] = useState("");

  useEffect(() => {
    let cancelled = false;
    void apiGet<unknown>(API_BASE, "/preview-feedback")
      .then((data) => {
        if (!cancelled) setFeedback(readFeedback(data));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const choose = useCallback(async (choiceKey: string, optionValue: string): Promise<void> => {
    try {
      const res = await apiPost<{ saved?: boolean; feedback?: unknown }>(API_BASE, "/preview-feedback", {
        choiceKey,
        optionValue,
      });
      const next = readFeedback(res?.feedback);
      setFeedback(next);
      setSavedHint("已记下这一票，随时可以改。");
    } catch {
      setSavedHint("这次没有记上，请再点一次。");
    }
  }, []);

  const startIngest = async (): Promise<void> => {
    if (starting) return;
    setStarting(true);
    setStartError("");
    try {
      const res = await apiPost<Record<string, unknown>>(API_BASE, "/ingest/runs/start", {
        directoryName: "装修资料",
        clientRequestId: `sfpv-${String(Date.now())}`,
      });
      const id = typeof res?.runId === "string" ? res.runId : "";
      if (!id) setStartError("服务端没有返回 runId，请重试。");
      else setRunId(id);
    } catch {
      setStartError("没能启动整理演示，请确认隔离数据目录已经种好。");
    } finally {
      setStarting(false);
    }
  };

  const pressed = (key: string, value: string): boolean => feedback[key] === value;

  return (
    <div data-testid="preview-panel-onboarding">
      <section className="sfpv-card" style={{ marginTop: 0 }} data-testid="onboarding-ab-demo">
        <h2 className="sfpv-card-title">冷启动 A/B 交互演示</h2>
        <p className="sfpv-muted">commandview 冒泡与 shell.overlay 层级等 8 项真机项待复核。</p>
        <OnboardingWizard apiBase={API_BASE} illustrationUrl={FINAL_ONBOARDING_ILLUSTRATION_URL} />
        <div className="sfpv-card" data-testid="ingest-demo">
          <h3 className="sfpv-card-title">冷启动 B · 装修资料整理演示</h3>
          <div className="sfpv-stack" style={{ flexDirection: "row", flexWrap: "wrap" }}>
            <button type="button" className="sfpv-btn" data-testid="start-ingest-demo" disabled={starting} onClick={() => void startIngest()}>
              {starting ? "正在载入…" : "载入装修资料整理演示"}
            </button>
            <button type="button" className="sfpv-btn" data-testid="open-directory-ingest-modal" onClick={() => setDirModalOpen(true)}>
              打开目录初建弹窗
            </button>
          </div>
          {startError ? <p role="alert">{startError}</p> : null}
          {runId ? <IngestProgressCard runId={runId} apiBase={API_BASE} /> : null}
          {dirModalOpen ? (
            <DirectoryIngestModal
              open={true}
              apiBase={API_BASE}
              onClose={() => setDirModalOpen(false)}
              onRunStarted={(id) => setRunId(id)}
            />
          ) : null}
        </div>
      </section>

      <section className="sfpv-card" data-testid="art-feedback-card">
        <h2 className="sfpv-card-title">美术定稿确认与偏好回看</h2>
        <p className="sfpv-muted">这 4 项美术你已在素材专线确认定稿（都定稿），现已作为正式资产接入；如需调整仍可在此记录偏好或直接告诉 PM。</p>
        <p className="sfpv-muted">偏好选择只在你点击后写入本隔离预览目录的本地记录，未点击前不会自动写入。</p>
        <div className="sfpv-card">
          <div className="sfpv-card-title">① 正比立绘定稿确认：日常就用这张开心主立绘</div>
          <div className="sfpv-stack" style={{ flexDirection: "row", flexWrap: "wrap" }}>
            <button
              type="button"
              className="sfpv-btn"
              data-testid="feedback-portrait-calm"
              aria-pressed={pressed("portraitMainRole", "calm-main")}
              onClick={() => void choose("portraitMainRole", "calm-main")}
            >
              默认日常（calm）主立绘
            </button>
            <button
              type="button"
              className="sfpv-btn"
              data-testid="feedback-portrait-happy"
              aria-pressed={pressed("portraitMainRole", "happy-frame")}
              onClick={() => void choose("portraitMainRole", "happy-frame")}
            >
              开心（happy）表情帧
            </button>
          </div>
        </div>
        <div className="sfpv-card">
          <div className="sfpv-card-title">② M4 冷启动插图选哪版</div>
          <div className="sfpv-art-grid">
            <div className="sfpv-art-tile">
              <img src={FINAL_ONBOARDING_ILLUSTRATION_URL} alt="M4 冷启动插图 · 已定稿 · 透明抠底版" />
              <div className="sfpv-muted">已定稿 · 透明抠底版</div>
              <button
                type="button"
                className="sfpv-btn"
                data-testid="feedback-m4-alpha"
                aria-pressed={pressed("m4IllustrationVariant", "alpha")}
                onClick={() => void choose("m4IllustrationVariant", "alpha")}
              >
                选这版
              </button>
            </div>
            <div className="sfpv-art-tile">
              <img src="/superfish/api/v3/preview-assets/m4-onboarding-fade.png" alt="M4 冷启动插图 · 备选未选 · 底部羽化版" />
              <div className="sfpv-muted">备选未选 · 底部羽化版</div>
              <button
                type="button"
                className="sfpv-btn"
                data-testid="feedback-m4-fade"
                aria-pressed={pressed("m4IllustrationVariant", "fade")}
                onClick={() => void choose("m4IllustrationVariant", "fade")}
              >
                选这版
              </button>
            </div>
          </div>
        </div>
        <div className="sfpv-card">
          <div className="sfpv-card-title">③ 样板 1 审美方向</div>
          <div className="sfpv-stack" style={{ flexDirection: "row", flexWrap: "wrap" }}>
            {(Object.keys(DELIVERY_THEME_PRESETS) as VisualPresetKey[]).map((key) => (
              <button
                key={key}
                type="button"
                className="sfpv-btn"
                data-testid={`feedback-sample1-preset-${key}`}
                aria-pressed={pressed("sample1VisualPreset", key)}
                onClick={() => void choose("sample1VisualPreset", key)}
              >
                {DELIVERY_THEME_PRESETS[key].label}
              </button>
            ))}
          </div>
          <div className="sfpv-stack" style={{ marginTop: 10 }}>
            <textarea
              className="sfpv-note-area"
              aria-label="样板 1 审美补充意见"
              placeholder="想补充一句审美意见，可以写在这里（最多 500 字）"
              value={noteDraft}
              maxLength={500}
              onChange={(e) => setNoteDraft(e.target.value)}
            />
            <div>
              <button
                type="button"
                className="sfpv-btn"
                data-testid="feedback-note-save"
                onClick={() => void choose("sample1FeedbackNote", noteDraft.slice(0, 500))}
              >
                记下这句意见
              </button>
            </div>
          </div>
        </div>
        <div className="sfpv-muted" data-testid="feedback-saved-hint" role="status">
          {savedHint || (Object.keys(feedback).length > 0 ? "已读取本机保存的拍板记录" : "还没有拍板记录")}
        </div>
      </section>
    </div>
  );
}

/* ------------------------------------------------------------------- the root */

export function SamplePreviewWorkbench(props: SamplePreviewWorkbenchProps): ReactElement {
  const [tab, setTab] = useState<WorkbenchTab>("home");
  const [dark, setDark] = useState<boolean>(() => {
    try {
      return typeof document !== "undefined" && document.body.hasAttribute("data-ds-dark-theme");
    } catch {
      return false;
    }
  });
  const [resultPreset, setResultPreset] = useState<VisualPresetKey>("host");

  const toggleTheme = (): void => {
    setDark((prev) => {
      const next = !prev;
      try {
        if (typeof document !== "undefined") {
          if (next) document.body.setAttribute("data-ds-dark-theme", "");
          else document.body.removeAttribute("data-ds-dark-theme");
        }
      } catch {
        /* DOM may be absent in a pure unit test */
      }
      return next;
    });
  };

  const t = dark ? DARK_TOKENS : LIGHT_TOKENS;

  return (
    <div className="sfpv-root" data-testid="sample-preview-workbench" data-sfpv-theme={dark ? "dark" : "light"} style={tokensToStyle(t)}>
      <style>{WORKBENCH_CSS}</style>
      <header className="sfpv-topbar">
        <img src={FINAL_LOGO_URL} alt="" width={36} height={36} />
        <div>
          <div className="sfpv-brand-title">超级肥鱼 · 潮汐来信</div>
          <div className="sfpv-brand-sub">3.0 样板预览 · 隔离合成数据</div>
        </div>
        <div className="sfpv-topbar-right">
          <span className="sfpv-badge" data-testid="art-final-status-badge" style={{ background: dark ? "rgba(16, 185, 129, 0.18)" : "rgba(15, 115, 80, 0.12)", color: dark ? "#6ee7b7" : "#0f7350" }}>
            立绘与插图已定稿
          </span>
          <button type="button" className="sfpv-btn" data-testid="workbench-theme-toggle" onClick={toggleTheme}>
            {dark ? "切到浅色" : "切到深色"}
          </button>
          <button type="button" className="sfpv-btn" data-testid="workbench-switch-classic" onClick={props.onSwitchClassic}>
            切回经典界面
          </button>
        </div>
      </header>
      <nav className="sfpv-nav" aria-label="3.0 样板预览导航">
        {WORKBENCH_TABS.map((item) => (
          <button
            key={item.key}
            type="button"
            className="sfpv-nav-btn"
            data-testid={`workbench-tab-${item.key}`}
            aria-selected={tab === item.key}
            onClick={() => setTab(item.key)}
          >
            {item.label}
          </button>
        ))}
      </nav>
      <main className="sfpv-main">
        {tab === "home" ? <HomeTab openSession={props.openSession} /> : null}
        {tab === "results" ? (
          <ResultsTab preset={resultPreset} onPreset={setResultPreset} openSession={props.openSession} />
        ) : null}
        {tab === "steering" ? <SteeringTab openSession={props.openSession} /> : null}
        {tab === "onboarding" ? <OnboardingTab /> : null}
      </main>
    </div>
  );
}

/**
 * Main-panel root switch: default = the 3.0 preview workbench; URL `?classic=1` or the
 * 切回经典界面 button = the original SuperfishMainPanel, unchanged.
 */
export function SamplePreviewRoot(props: {
  readonly openSession?: (sessionId: string) => void;
  readonly children: ReactElement;
}): ReactElement {
  const [classic, setClassic] = useState<boolean>(() => {
    try {
      return typeof window !== "undefined" && new URLSearchParams(window.location.search).get("classic") === "1";
    } catch {
      return false;
    }
  });
  if (classic) {
    return (
      <div data-testid="classic-panel-wrap">
        <div style={{ display: "flex", justifyContent: "flex-end", padding: "4px 10px" }}>
          <button type="button" className="sfpv-btn" data-testid="back-to-preview" onClick={() => setClassic(false)}>
            回到 3.0 样板预览
          </button>
        </div>
        {props.children}
      </div>
    );
  }
  return <SamplePreviewWorkbench openSession={props.openSession} onSwitchClassic={() => setClassic(true)} />;
}
