/**
 * SuperFish v2.6 `设置` Tab — 1040×780 系统内核与诊断控制台（System Kernel & Diagnostics Deck）.
 *
 * 版面契约（零卡套卡、齐平仪器台）：
 *  - `.sf-deck-shell` 满屏装载，顶部 `.sf-glass.sf-deck-bar` 光学状态栏；
 *  - 主体 `.sf-glass.sf-optic-stage.sf-deck-grid--narrow` 双栏齐平：
 *    左 = 248px 硬件模块导航轨（`// SUBSYSTEMS` 头 + 6 个 `.sf-queue-row` 子系统行 + 底部遥测摘要条）；
 *    右 = 无外层套盒的滚动控制台（`.sf-tech-head` 模块头 + `.sf-deck-scroll` 挂载区）。
 *
 * v2.6 性能契约（与宿主 SWR 缓存层协同）：
 *  - `/settings/overview` 是唯一首屏请求，且首帧直接由模块缓存同步水合（通常 0ms 命中，
 *    因为外壳已为偏好主题读过同一个 key），30s 内不重复请求；
 *  - `/llm/models` 彻底拆出首屏：它是一次逐供应商串行的宿主巡检，只有在人真正打开
 *    「模型路由与预算」之后才发，之后常驻 120s SWR 条目——再慢的供应商也拖不慢任何分组；
 *  - 6 个分组懒挂载后保活（`display` 切换而非卸载），回到「存储与语料分层」时
 *    reconcile / relocation 状态与四路请求都原样保留，不会重新发一遍。
 *
 * 六个子系统子模块 `src/client/pages/settings/*` 100% 透传原有 props 与 API 能力：
 *  01 `ExecutorsSection`       — 对外执行器探测、策略干跑、外发人工审批与旗舰主脑预设
 *  02 `ModelsBudgetSection`    — 后台并发预算与按供应商分组的模型路由
 *  03 `StorageCorpusSection`   — 托管目录迁移、四层水位、多宿主采集与令牌审计
 *  04 `PoliciesSection` + `AuditsSection` — 6 层策略试算、授权管理与四格留痕审计
 *  05 `PrefsSection`           — 主题同步、静默免打扰与偏好自动代答
 *  06 `HealthBackupSection`    — 三库健康、全量哈希链核验与分层在线热备
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  jsonRequestInit,
  type DoctorDto,
  type HealthDto,
  type LlmModelsCatalogDto,
  type SettingsOverviewDto,
} from "../api.ts";
import { uiMemory } from "../cache.ts";
import { CoordTag, ErrorBanner, NoticeBanner, StatusDot, type Tone } from "../components/Primitives.tsx";
import { useSwrSuperfish } from "../hooks/useSwrSuperfish.ts";
import type { ThemeMode } from "../theme.ts";
import { AboutSection } from "./settings/AboutSection.tsx";
import { AuditsSection } from "./settings/AuditsSection.tsx";
import { ExecutorsSection } from "./settings/ExecutorsSection.tsx";
import { HealthBackupSection } from "./settings/HealthBackupSection.tsx";
import { ModelsBudgetSection } from "./settings/ModelsBudgetSection.tsx";
import { PoliciesSection } from "./settings/PoliciesSection.tsx";
import { PrefsSection } from "./settings/PrefsSection.tsx";
import { StorageCorpusSection } from "./settings/StorageCorpusSection.tsx";

export type SettingsGroupId = "models" | "executors" | "storage" | "prefs" | "security" | "health" | "about";

interface SettingsModuleMeta {
  readonly id: SettingsGroupId;
  readonly no: string;
  readonly label: string;
  readonly duty: string;
}

/** 工程顺序：先外发通道，再路由预算，然后存储、权限、偏好，最后才是排障用的健康与热备。 */
const MODULES: readonly SettingsModuleMeta[] = [
  {
    id: "executors",
    no: "01",
    label: "执行器与外发",
    duty: "CLI 探测、策略干跑与外发人工审批的放行前置",
  },
  {
    id: "models",
    no: "02",
    label: "模型路由与预算",
    duty: "后台并发上限与受控用途枚举绑定的默认模型",
  },
  {
    id: "storage",
    no: "03",
    label: "存储与语料分层",
    duty: "托管目录迁移、四层水位与多宿主采集令牌",
  },
  {
    id: "security",
    no: "04",
    label: "权限策略与留痕",
    duty: "6 层策略试算、中文授权与四格留痕审计",
  },
  {
    id: "prefs",
    no: "05",
    label: "交互偏好",
    duty: "主题同步、静默免打扰与偏好自动代答",
  },
  {
    id: "health",
    no: "06",
    label: "三库健康与热备",
    duty: "三库状态、哈希链核验与分层在线热备",
  },
  {
    id: "about",
    no: "07",
    label: "关于",
    duty: "插件名、运行时版本与数据目录坐标",
  },
];

const SETTINGS_OVERVIEW_PATH = "/settings/overview";
const LLM_MODELS_PATH = "/llm/models";

const THEME_ORDER: readonly ThemeMode[] = ["auto", "light", "dark"];
const THEME_LABEL: Readonly<Record<ThemeMode, string>> = {
  auto: "跟随宿主",
  light: "浅色",
  dark: "深色",
};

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
  const initialGroup: SettingsGroupId = requestedGroup ?? uiMemory.lastSettingsGroup;

  const [group, setGroup] = useState<SettingsGroupId>(initialGroup);
  const [visitedGroups, setVisitedGroups] = useState<ReadonlySet<SettingsGroupId>>(
    () => new Set<SettingsGroupId>([initialGroup]),
  );
  const [error, setError] = useState<{ readonly code: string; readonly message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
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
    uiMemory.lastSettingsGroup = group;
    setVisitedGroups((prev) => (prev.has(group) ? prev : new Set<SettingsGroupId>([...prev, group])));
  }, [group]);

  // External deep-link (e.g. from the knowledge-base root-missing banner).
  useEffect(() => {
    if (!requestedGroup) return;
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
    const res = await fetchSuperfish<{ readonly saved?: boolean }>(
      "/settings/prefs",
      jsonRequestInit({ themeMode: mode, actor: "owner" }),
    );
    setThemeSaving(null);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    // 写盘成功后由 cache 域的写后失效自动回灌总览，这里只需立即切换宿主调色板。
    themeHydratedRef.current = true;
    onThemeModeChange(mode);
    setNotice(`主题已切换为「${THEME_LABEL[mode]}」并写入本地控制库。`);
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
  const groupStyle = (id: SettingsGroupId): { display: "flex" | "none"; flexDirection: "column"; gap: number } => ({
    display: group === id ? "flex" : "none",
    flexDirection: "column",
    gap: 10,
  });

  /** 每个子系统行底的实时遥测（计数 / 状态灯 / 当前生效值），左栏一眼看清底数。 */
  const telemetry = (id: SettingsGroupId): ReactNode => {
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
        return (
          <>
            <span className="sf-mono">{tailPath(props.health?.storageLocations?.corpusRoot)}</span>
            {" · 冷热分卷"}
          </>
        );
      case "security":
        return (
          <>
            <span className="sf-mono">{data?.policies.length ?? 0}</span>
            {" 策略 · "}
            <span className="sf-mono">{data?.audits.length ?? 0}</span>
            {" 审计"}
          </>
        );
      case "prefs":
        return (
          <>
            {THEME_LABEL[themeMode]}
            {" · "}
            {data?.prefs.quietMode ? "静默免打扰" : "正常提醒"}
          </>
        );
      case "health":
        return (
          <>
            <span style={{ display: "inline-block", marginRight: 5, verticalAlign: "middle" }}>
              <StatusDot tone={healthOk === null ? "neutral" : healthOk ? "ok" : "danger"} />
            </span>
            {healthOk === null ? "读取中" : healthOk ? "三库健康" : "存在异常"}
            {" · "}
            <span className="sf-mono">{backups.length}</span>
            {" 快照"}
          </>
        );
      default:
        return null;
    }
  };

  return (
    <div className="sf-deck-shell">
      {/* ── 顶部光学状态栏 ───────────────────────────────────────────────── */}
      <header className="sf-glass sf-deck-bar">
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flexWrap: "wrap" }}>
          <CoordTag tone="accent">SYS·KERNEL</CoordTag>
          <strong style={{ fontSize: 16, fontWeight: 650, letterSpacing: "-0.012em" }}>
            系统内核与控制台
          </strong>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 9,
              marginLeft: 2,
              paddingLeft: 9,
              borderLeft: "1px solid var(--sf-hairline)",
            }}
          >
            {(
              [
                ["CTL", "control", "控制与治理库"],
                ["MEM", "memory", "记忆与知识库"],
                ["CRP", "corpus", "全域语料热库"],
              ] as const
            ).map(([tag, db, title]) => (
              <span
                key={tag}
                title={`${title}：${props.health ? (props.health.databases[db].ok ? "健康" : "异常") : "读取中"}`}
                style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
              >
                <StatusDot tone={dbTone(props.health?.databases[db].ok)} />
                <span className="sf-mono" style={{ fontSize: 16, color: "var(--sf-ink-3)", letterSpacing: "0.03em" }}>
                  {tag}
                </span>
              </span>
            ))}
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 7, flexShrink: 0, marginLeft: "auto" }}>
          <div className="sf-chip-bar" role="group" aria-label="界面主题快速切换">
            {THEME_ORDER.map((mode) => (
              <button
                key={mode}
                type="button"
                className="sf-chip"
                data-active={themeMode === mode ? "true" : "false"}
                aria-pressed={themeMode === mode}
                title={`界面主题：${THEME_LABEL[mode]}`}
                disabled={themeSaving !== null}
                onClick={() => void quickTheme(mode)}
              >
                {themeSaving === mode ? "同步中…" : THEME_LABEL[mode]}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="sf-btn sf-btn-sm"
            onClick={refreshAll}
            disabled={refreshing}
            title="重新读取设置总览与宿主模型目录"
          >
            {refreshing ? "刷新中…" : "刷新配置"}
          </button>
        </div>
      </header>

      {/* ── 双栏齐平仪器台 ───────────────────────────────────────────────── */}
      <section className="sf-glass sf-optic-stage sf-deck-grid sf-deck-grid--narrow">
        {/* 左：硬件模块导航轨 */}
        <aside className="sf-deck-col">
          <div className="sf-tech-head" style={{ flexShrink: 0 }}>
            <span className="sf-tech-code">// SUBSYSTEMS</span>
            <span className="sf-mono" style={{ fontSize: 16, color: "var(--sf-ink-3)", letterSpacing: "0.04em" }}>
              {MODULES.length} MODULES
            </span>
          </div>

          <div
            className="sf-deck-scroll sf-pane-scroll"
            role="tablist"
            aria-label="设置子系统导航"
            aria-orientation="vertical"
          >
            {MODULES.map((m) => {
              const active = group === m.id;
              return (
                <button
                  key={m.id}
                  type="button"
                  role="tab"
                  id={`sf-settings-tab-${m.id}`}
                  aria-selected={active}
                  aria-controls="sf-settings-panel"
                  className="sf-queue-row"
                  data-active={active ? "true" : "false"}
                  title={`${m.no} · ${m.label} — ${m.duty}`}
                  onClick={() => setGroup(m.id)}
                >
                  <span style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                    <span
                      className="sf-mono"
                      style={{
                        fontSize: 16,
                        fontWeight: 700,
                        letterSpacing: "0.05em",
                        flexShrink: 0,
                        color: active ? "var(--sf-zone-accent)" : "var(--sf-ink-3)",
                      }}
                    >
                      {m.no}
                    </span>
                    <strong
                      style={{
                        fontSize: 16,
                        fontWeight: active ? 650 : 560,
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                    >
                      {m.label}
                    </strong>
                  </span>
                  <span
                    className="sf-num"
                    style={{
                      display: "block",
                      minWidth: 0,
                      fontSize: 16,
                      color: "var(--sf-ink-3)",
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {telemetry(m.id)}
                  </span>
                </button>
              );
            })}
          </div>

          {/* 底部紧凑遥测摘要条 */}
          <div className="sf-section-band" style={{ flexShrink: 0 }}>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 6,
                fontSize: 16,
                color: "var(--sf-ink-3)",
              }}
            >
              <span className="sf-mono" title="当前生效的数据模型版本（来自 /health）">
                SCHEMA {props.health?.edition ?? "—"}
              </span>
              <span className="sf-mono" title="已保存的分层在线热备快照总数">
                {backups.length} 份快照
              </span>
            </div>
            <button
              type="button"
              className="sf-chip"
              data-active={showTechIds ? "true" : "false"}
              aria-pressed={showTechIds}
              style={{ alignSelf: "flex-start" }}
              title="在权限策略与审计轨迹行内展开底层技术编码（策略标识 / 能力键 / 授权凭据）"
              onClick={() => setShowTechIds((v) => !v)}
            >
              <StatusDot tone={showTechIds ? "accent" : "neutral"} />
              底层技术编码
            </button>
          </div>
        </aside>

        {/* 右：无外层套盒的滚动控制台（懒挂载后保活） */}
        <section
          className="sf-deck-col"
          id="sf-settings-panel"
          role="tabpanel"
          aria-labelledby={`sf-settings-tab-${activeModule.id}`}
        >
          <div className="sf-tech-head" style={{ flexWrap: "wrap", gap: 8, flexShrink: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0, flex: "1 1 auto" }}>
              <span className="sf-tech-code">{activeModule.no}</span>
              <strong style={{ fontSize: 16, fontWeight: 650, flexShrink: 0 }}>
                {activeModule.label}
              </strong>
              <span
                style={{
                  fontSize: 16,
                  color: "var(--sf-ink-3)",
                  minWidth: 0,
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                {activeModule.duty}
              </span>
            </div>
            {group === "security" && (
              <button
                type="button"
                className="sf-chip"
                data-active={showTechIds ? "true" : "false"}
                aria-pressed={showTechIds}
                style={{ flexShrink: 0 }}
                title="在策略与审计行内展开底层技术编码"
                onClick={() => setShowTechIds((v) => !v)}
              >
                <StatusDot tone={showTechIds ? "accent" : "neutral"} />
                显示底层技术编码
              </button>
            )}
          </div>

          {(bannerError || notice) && (
            <div
              style={{
                flexShrink: 0,
                padding: "8px 12px",
                display: "flex",
                flexDirection: "column",
                gap: 6,
                borderBottom: "1px solid var(--sf-hairline)",
              }}
            >
              {bannerError && (
                <ErrorBanner
                  code={bannerError.code}
                  message={bannerError.message}
                  onRetry={() => void handleReload()}
                />
              )}
              {notice && <NoticeBanner message={notice} onDismiss={() => setNotice(null)} />}
            </div>
          )}

          <div
            className="sf-deck-scroll sf-pane-scroll"
            style={{ padding: "12px 14px", display: "flex", flexDirection: "column", gap: 10 }}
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
              <div className="sf-mono" style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>
                正在挂载 {activeModule.no} 子系统遥测…（模型目录不参与首屏，绝不会拖慢这里）
              </div>
            )}
          </div>
        </section>
      </section>
    </div>
  );
}
