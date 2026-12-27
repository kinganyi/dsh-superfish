import { savePreferences, THEME_ORDER, THEME_LABEL } from "../preferences.ts";
import { BusyLabel } from "../components/BusyLabel.tsx";
import { Feedback, useFeedback } from "../components/Feedback.tsx";
import { Glyph } from "../components/Icons.tsx";
import { Seascape } from "../components/Seascape.tsx";
import { settingsStyles } from "./settings/styles.ts";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  type DoctorDto,
  type HealthDto,
  type LlmModelsCatalogDto,
  type SettingsOverviewDto,
} from "../api.ts";
import { uiMemory } from "../cache.ts";
import { ErrorBanner, StatusDot, type Tone } from "../components/Primitives.tsx";
import { useSwrSuperfish } from "../hooks/useSwrSuperfish.ts";
import type { ThemeMode } from "../theme.ts";
import { AboutSection } from "./settings/AboutSection.tsx";
import { AvatarSection } from "./settings/AvatarSection.tsx";
import { AuditsSection } from "./settings/AuditsSection.tsx";
import { ExecutorsSection } from "./settings/ExecutorsSection.tsx";
import { HealthBackupSection } from "./settings/HealthBackupSection.tsx";
import { ModelsBudgetSection } from "./settings/ModelsBudgetSection.tsx";
import { PoliciesSection } from "./settings/PoliciesSection.tsx";
import { PrefsSection } from "./settings/PrefsSection.tsx";
import { StationsSection } from "./settings/StationsSection.tsx";
import { StorageCorpusSection } from "./settings/StorageCorpusSection.tsx";
import { GovernanceSection } from "./settings/w24-governance/GovernanceSection.tsx";
import { StorageCenterSection } from "./settings/w3-storage/StorageCenterSection.tsx";
import { CapabilityTierPanel } from "./settings/w3-storage/CapabilityTierPanel.tsx";
import { RuntimeProbePanel } from "./settings/w3-storage/RuntimeProbePanel.tsx";
import { shortGitCommit } from "../utils/build-info.ts";

export type SettingsGroupId = import("../cache.ts").SettingsGroupMemory;
/** Page-local module ids: includes the W24 M2 "协作与存储治理" group without widening the persisted union. */
type SettingsModuleId = SettingsGroupId | "w24gov" | "w3center" | "w3cap" | "w3probe";

interface SettingsModuleMeta {
  readonly id: SettingsModuleId;
  readonly label: string;
  readonly duty: string;
}

/** 设置分组：外发通道、路由预算、存储、权限、偏好、健康检查与关于。 */
const MODULES: readonly SettingsModuleMeta[] = [
  {
    id: "executors",
    label: "执行器与外发",
    duty: "管理执行器、远程驻点，测试连接与派发权限。外发需审批。",
  },
  {
    id: "models",
    label: "模型路由与预算",
    duty: "设置后台并发上限，为不同任务指定默认模型。",
  },
  {
    id: "storage",
    label: "存储与语料",
    duty: "管理目录迁移、存储分层、接入来源、令牌与访问日志。",
  },
  {
    id: "w24gov",
    label: "协作与存储治理",
    duty: "能力参数与预算预留、伙伴建档与转发回执，统一真相、路径根与资料巡检。",
  },
  {
    id: "w3center",
    label: "存储与备份中心",
    duty: "存储根位置与占用清单、外部目录纳管入口、三判据真备份与隔离恢复演练。",
  },
  {
    id: "w3cap",
    label: "全能力三层开关",
    duty: "L0 只读快速开关、L1 可写 AI 帮配、L2 危险/外部执行人工确认矩阵。",
  },
  {
    id: "w3probe",
    label: "设备与执行器探测帮配",
    duty: "探测本机 Node/Python/Git 与 K9 运行节点、执行器，给出真实帮配建议。",
  },
  {
    id: "security",
    label: "权限与审计",
    duty: "模拟测试权限、管理授权规则并查看安全审计日志。",
  },
  {
    id: "prefs",
    label: "交互偏好",
    duty: "调整界面主题、免打扰与自动代答。",
  },
  {
    id: "health",
    label: "健康检查与备份",
    duty: "检查数据完整性并管理三判据真备份与隔离恢复演练。",
  },
  {
    id: "about",
    label: "关于",
    duty: "查看插件版本、运行环境与数据目录。",
  },
];

const SETTINGS_OVERVIEW_PATH = "/settings/overview";
const LLM_MODELS_PATH = "/llm/models";

function dbTone(present: boolean | undefined): Tone {
  return present === undefined ? "neutral" : present ? "ok" : "danger";
}

/** 路径只留末两段，导航轨里不铺整条绝对路径（留足横向余量给状态词）。 */
function tailPath(path: string | null | undefined): string {
  if (!path) return "—";
  const parts = path.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return "—";
  return parts.slice(-2).join("/");
}

export function SettingsPage(props: {
  /** Keep-Alive gate: a hidden page issues zero requests (no polling, no catalog walk). */
  readonly isActive?: boolean;
  /** External deep-link target (e.g. 「记忆与知识 → 前往重绑目录」 jumps to `storage`). */
  readonly requestedGroup?: SettingsGroupId | null;
  readonly onRequestedGroupHandled?: () => void;
  readonly health: HealthDto | null;
  readonly doctor: DoctorDto | null;
  readonly doctorError?: string | null;
  readonly themeMode: ThemeMode;
  readonly onThemeModeChange: (mode: ThemeMode) => void;
  readonly verifyingChain: boolean;
  readonly onVerifyChain: () => void;
  readonly onOverviewChanged?: () => void;
}): ReactNode {
  const isActive = props.isActive !== false;
  const requestedGroup = props.requestedGroup ?? null;
  const initialGroup: SettingsModuleId = requestedGroup ?? uiMemory.lastSettingsGroup;

  const [group, setGroup] = useState<SettingsModuleId>(initialGroup);
  const [visitedGroups, setVisitedGroups] = useState<ReadonlySet<SettingsModuleId>>(
    () => new Set<SettingsModuleId>([initialGroup]),
  );
  const { notice, setNotice, error, setError } = useFeedback();
  const [showTechIds, setShowTechIds] = useState(false);
  const [themeSaving, setThemeSaving] = useState<ThemeMode | null>(null);

  const { onThemeModeChange, onOverviewChanged, onRequestedGroupHandled, themeMode } = props;
  /** 持久化主题只在首次读盘时回灌宿主，后续刷新不覆盖用户在页面里刚做的选择。 */
  const themeHydratedRef = useRef(false);

  // `/settings/overview`: shared with the shell's theme hydration → usually a 0ms cache hit.
  const settingsQuery = useSwrSuperfish<SettingsOverviewDto>(SETTINGS_OVERVIEW_PATH, {
    enabled: isActive,
    staleTimeMs: 30_000,
  });
  // `/llm/models`: own slow lane, only after the human opens 「模型路由与预算」.
  const modelsQuery = useSwrSuperfish<LlmModelsCatalogDto>(LLM_MODELS_PATH, {
    enabled: isActive && visitedGroups.has("models"),
    staleTimeMs: 120_000,
    timeoutMs: 15_000,
  });

  const data = settingsQuery.data;
  const reloadSettings = settingsQuery.refresh;

  // Lazy-mount once, then keep alive so returning to a group is instant.
  useEffect(() => {
    if (group !== "w24gov" && group !== "w3center" && group !== "w3cap" && group !== "w3probe") {
      uiMemory.lastSettingsGroup = group;
    }
    setVisitedGroups((prev) => (prev.has(group) ? prev : new Set<SettingsModuleId>([...prev, group])));
  }, [group]);

  // External deep-link (e.g. from the knowledge-base root-missing banner).
  useEffect(() => {
    if (!requestedGroup) return;
    setQuery("");
    setGroup(requestedGroup);
    onRequestedGroupHandled?.();
  }, [onRequestedGroupHandled, requestedGroup]);

  // Keep the shell palette in sync with the persisted preference (first read only).
  const persistedThemeMode = data?.prefs?.themeMode;
  useEffect(() => {
    if (themeHydratedRef.current) return;
    if (persistedThemeMode !== "auto" && persistedThemeMode !== "light" && persistedThemeMode !== "dark") return;
    themeHydratedRef.current = true;
    onThemeModeChange(persistedThemeMode);
  }, [onThemeModeChange, persistedThemeMode]);

  const handleReload = useCallback(async (): Promise<void> => {
    await reloadSettings();
    if (visitedGroups.has("models")) await modelsQuery.refresh();
  }, [modelsQuery, reloadSettings, visitedGroups]);

  /** 顶栏快速主题：直接落库 `POST /settings/prefs`，成功后再回调宿主切换调色板。 */
  const quickTheme = async (mode: ThemeMode): Promise<void> => {
    if (mode === themeMode) return;
    setThemeSaving(mode);
    setError(null);
    const res = await savePreferences({ themeMode: mode });
    setThemeSaving(null);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    // 写盘成功后由 cache 域的写后失效自动回灌总览，这里只需立即切换宿主调色板。
    themeHydratedRef.current = true;
    onThemeModeChange(mode);
    setNotice(`主题已切换为「${THEME_LABEL[mode]}」。`);
  };

  const refreshAll = (): void => {
    setNotice(null);
    void handleReload();
  };

  const bannerError = error ?? settingsQuery.error;
  const refreshing = settingsQuery.isValidating;
  const activeModule = MODULES.find((m) => m.id === group) ?? MODULES[0]!;
  const healthOk = props.health ? props.health.ok : null;
  const backups = data?.backups ?? [];

  /** Keep-alive slot: mounted once, hidden with `display` so no request re-fires. */
  const groupStyle = (id: SettingsModuleId): { display: "flex" | "none"; flexDirection: "column"; gap: number } => ({
    display: group === id ? "flex" : "none",
    flexDirection: "column",
    gap: 10,
  });

  /** 每个子系统行底的实时遥测（计数 / 状态灯 / 当前生效值），左栏一眼看清底数。 */
  const telemetry = (id: SettingsModuleId): ReactNode => {
    switch (id) {
      case "executors": {
        const ready = (data?.executors ?? []).filter((e) => e.lastProbeStatus === "ready").length;
        return (
          <>
            <span className="sf-mono">{data?.executors.length ?? 0}</span>
            {" 个 · "}
            <span className="sf-mono">{ready}</span>
            {" 就绪"}
          </>
        );
      }
      case "models":
        return (
          <>
            <span className="sf-mono">{data?.deciders.length ?? 0}</span>
            {" 路由 · "}
            <span className="sf-mono">{data?.budgets.length ?? 0}</span>
            {" 预算"}
          </>
        );
      case "storage":
        return <span className="sf-mono">{tailPath(props.health?.storageLocations?.corpusRoot)}</span>;
      case "w24gov":
        return null;
      case "w3center":
        return "占用 · 三判据备份";
      case "w3cap":
        return "L0 · L1 · L2 三层";
      case "w3probe":
        return "K9 探测";
      case "security":
        return (
          <>
            <span className="sf-mono">{data?.policies.length ?? 0}</span>
            {" 条规则 · "}
            <span className="sf-mono">{data?.audits.length ?? 0}</span>
            {" 条日志"}
          </>
        );
      case "prefs":
        return (
          <>
            {THEME_LABEL[themeMode]}
            {" · "}
            {data?.prefs.quietMode ? "免打扰" : "正常提醒"}
          </>
        );
      case "health":
        return (
          <>
            <span style={{ display: "inline-block", marginRight: 5, verticalAlign: "middle" }}>
              <StatusDot tone={healthOk === null ? "neutral" : healthOk ? "ok" : "danger"} />
            </span>
            {healthOk === null ? "读取中" : healthOk ? "状态正常" : "存在异常"}
            {" · "}
            <span className="sf-mono">{backups.length}</span>
            {" 快照"}
          </>
        );
      default:
        return null;
    }
  };

  const [query,setQuery] = useState("");
  const matches = MODULES.filter(m => [m.label,m.duty,m.id].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  const groupIcon = {executors:"executors",models:"branch",storage:"storage",w24gov:"security",w3center:"storage",w3cap:"security",w3probe:"pulse",security:"security",prefs:"settings",health:"pulse",about:"about"} as const;
  const settingsRef = useRef<HTMLDivElement>(null);
  useEffect(()=>{
    if (!isActive) return;
    const view = settingsRef.current?.closest(".sf-view");
    if (view && view.scrollTop > 100) view.scrollTop = 0;
  },[group]);
  const headerCommit = shortGitCommit(props.health?.build?.gitCommit);
  const headerVersion = props.health?.pluginVersion
    ? `v${props.health.pluginVersion}${headerCommit ? ` · ${headerCommit}` : ""}`
    : "版本未提供";
  return (
    <div className="sf-page" ref={settingsRef}>
      <style>{settingsStyles}</style>
      <Seascape zone="system" title="系统设置" subtitle={<>
        <StatusDot tone={dbTone(healthOk ?? undefined)}/>{healthOk === null ? "读取中" : healthOk ? "系统正常" : "需要检查"}
        <span className="sf-mono">{headerVersion}</span> · {backups.length} 份快照
      </>} actions={<>
        <div className="sf-subtabs" role="group" aria-label="界面主题快速切换">
          {THEME_ORDER.map(mode=><button key={mode} type="button" className="sf-subtab" data-active={themeMode===mode}
            aria-pressed={themeMode===mode} disabled={themeSaving!==null} onClick={()=>void quickTheme(mode)}>
            <i className="sf-mode" data-mode={mode}/><BusyLabel busy={themeSaving===mode} pending="切换中…">{THEME_LABEL[mode]}</BusyLabel>
          </button>)}
        </div>
        <button className="sf-btn sf-btn-sm" type="button" disabled={refreshing} onClick={refreshAll}><Glyph name="refresh" size={14}/><BusyLabel busy={refreshing} pending="刷新中…">刷新配置</BusyLabel></button>
      </>}/>
      <section className="sf-sys">
        <aside className="sf-config-index">
          <label><Glyph name="search" size={15}/><input type="search" aria-label="查找设置" placeholder="查找设置" value={query}
            onChange={e=>setQuery(e.target.value)}
            onKeyDown={e=>{
              if(e.nativeEvent.isComposing) return;
              if(e.key==="Enter" && matches[0]) {setGroup(matches[0].id);setQuery("");}
              if(e.key==="Escape") setQuery("");
            }}/></label>
          <nav aria-label="设置分组">
            {matches.length===0 && <button className="sf-btn sf-btn-sm" onClick={()=>setQuery("")}>清空搜索</button>}
            {matches.map(m=><button key={m.id} className="sf-module" type="button" title={m.duty} aria-current={group===m.id?"page":undefined}
              style={m.id==="w24gov"?{fontSize:15}:undefined}
              onClick={()=>{setQuery("");setGroup(m.id);}}>
              <Glyph name={groupIcon[m.id]} size={17}/>
              <span>{m.label}</span>
              <small>{m.id==="about" ? "SuperFish" : telemetry(m.id)}</small>
            </button>)}
          </nav>
        </aside>
        <section className="sf-sys-panel" aria-label={activeModule.label}>
          <header>
            <div><h2>{activeModule.label}</h2><p style={group==="w24gov"?{fontSize:15}:undefined}>{activeModule.duty}</p></div>
          </header>
          {bannerError && <ErrorBanner {...bannerError} inline={!data}
            retryLabel="重新读取" onDismiss={() => setError(null)}
            onRetry={() => { setError(null); void handleReload(); }} />}
          {notice && !bannerError &&
            <Feedback key={notice.id} tone="ok" message={notice.message} onDismiss={() => setNotice(null)} />}

          <div
            className="sf-config-content"
          >
            {visitedGroups.has("executors") && (
              <div style={groupStyle("executors")}>
                <ExecutorsSection
                  executors={data?.executors ?? []}
                  onReload={handleReload}
                  onOverviewChanged={onOverviewChanged}
                  onError={setError}
                  onNotice={setNotice}
                />
                <StationsSection
                  isActive={isActive && group === "executors"}
                  onOverviewChanged={onOverviewChanged}
                  onError={setError}
                  onNotice={setNotice}
                />
                <AvatarSection
                  isActive={isActive && group === "executors"}
                  onOverviewChanged={onOverviewChanged}
                  onError={setError}
                  onNotice={setNotice}
                />
              </div>
            )}

            {visitedGroups.has("models") && (
              <div style={groupStyle("models")}>
                <ModelsBudgetSection
                  budgets={data?.budgets ?? []}
                  deciders={data?.deciders ?? []}
                  llmCatalog={modelsQuery.data}
                  loadingModels={modelsQuery.isLoading}
                  onReload={handleReload}
                  onError={setError}
                  onNotice={setNotice}
                />
              </div>
            )}

            {visitedGroups.has("storage") && (
              <div style={groupStyle("storage")}>
                <StorageCorpusSection
                  isActive={isActive && group === "storage"}
                  onOverviewChanged={onOverviewChanged}
                  onError={setError}
                  onNotice={setNotice}
                />
              </div>
            )}

            {visitedGroups.has("w24gov") && (
              <div style={groupStyle("w24gov")}>
                <GovernanceSection isActive={isActive && group === "w24gov"} />
              </div>
            )}

            {visitedGroups.has("w3center") && (
              <div style={groupStyle("w3center")}>
                <StorageCenterSection
                  isActive={isActive && group === "w3center"}
                  onOpenGroup={(id) => setGroup(id as SettingsModuleId)}
                />
              </div>
            )}

            {visitedGroups.has("w3cap") && (
              <div style={groupStyle("w3cap")}>
                <CapabilityTierPanel isActive={isActive && group === "w3cap"} />
              </div>
            )}

            {visitedGroups.has("w3probe") && (
              <div style={groupStyle("w3probe")}>
                <RuntimeProbePanel isActive={isActive && group === "w3probe"} />
              </div>
            )}

            {visitedGroups.has("security") && (
              <div style={groupStyle("security")}>
                <PoliciesSection
                  policies={data?.policies ?? []}
                  showTechIds={showTechIds}
                  onShowTechIdsChange={setShowTechIds}
                  onReload={handleReload}
                  onError={setError}
                  onNotice={setNotice}
                />
                <AuditsSection audits={data?.audits ?? []} showTechIds={showTechIds} />
              </div>
            )}

            {visitedGroups.has("prefs") && (
              <div style={groupStyle("prefs")}>
                <PrefsSection
                  prefs={data?.prefs ?? null}
                  themeMode={themeMode}
                  onThemeModeChange={onThemeModeChange}
                  onReload={handleReload}
                  onError={setError}
                  onNotice={setNotice}
                />
              </div>
            )}

            {visitedGroups.has("about") && (
              <div style={groupStyle("about")}>
                <AboutSection
                  health={props.health}
                  doctor={props.doctor}
                  doctorError={props.doctorError}
                />
              </div>
            )}

            {visitedGroups.has("health") && (
              <div style={groupStyle("health")}>
                <HealthBackupSection
                  health={props.health}
                  doctor={props.doctor}
                  doctorError={props.doctorError}
                  verifyingChain={props.verifyingChain}
                  onVerifyChain={props.onVerifyChain}
                  backups={backups}
                  onReload={handleReload}
                  onError={setError}
                  onNotice={setNotice}
                />
              </div>
            )}

            {data === null && !bannerError && (
              <div className="sf-mono" style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
                正在读取设置…
              </div>
            )}
          </div>
        </section>
      </section>
    </div>
  );
}
