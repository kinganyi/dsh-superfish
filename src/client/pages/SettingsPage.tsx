import { THEME_LABEL } from "../preferences.ts";
import { SfLoading } from "../components/SfLoading.tsx";
import { Feedback, useFeedback } from "../components/Feedback.tsx";
import { Glyph } from "../components/Icons.tsx";
import { SfButton } from "../components/ui/SfButton.tsx";
import { SfInput } from "../components/ui/SfInput.tsx";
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
import { StatusDot, type Tone } from "../components/Primitives.tsx";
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
import { GovernanceSection, type GovTabId } from "./settings/w24-governance/GovernanceSection.tsx";
import { StorageCenterSection } from "./settings/w3-storage/StorageCenterSection.tsx";
import { CapabilityTierPanel, type TierKey } from "./settings/w3-storage/CapabilityTierPanel.tsx";
import { DeviceAgentBoard } from "../agent-link/DeviceAgentBoard.tsx";
import {
  SETTING_GROUP_LABEL,
  SETTING_GROUP_SECTION_LABEL,
  findSettingItemByAnchor,
  isPartnerGuideQuery,
  queryTerms,
  searchSettingItems,
  type SettingSearchItem,
} from "./settings/settingsItemIndex.ts";
import { useSuperfishNavigator } from "../platform/navigator.ts";
import { shortGitCommit } from "../utils/build-info.ts";
import { tailPath } from "../utils/format.ts";
import { applyThemeMode, hydrateThemeFromOverview } from "../theme-store.ts";
import { useTypographySize } from "../typography-tokens.ts";

export type SettingsGroupId = import("../cache.ts").SettingsGroupMemory;
/** Page-local module ids: includes the W24 M2 "协作规则与巡检" group without widening the persisted union. */
export type SettingsModuleId = SettingsGroupId | "w24gov" | "w3center" | "w3cap" | "w3probe" | "self";

interface SettingsModuleMeta {
  readonly id: SettingsModuleId;
  readonly label: string;
  readonly duty: string;
}

/** 设置分区：外发通道、路由预算、存储、权限、偏好、健康检查与关于。12 个 key 保持不变。 */
const MODULES: readonly SettingsModuleMeta[] = [
  {
    id: "executors",
    label: "连接与外发",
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
    duty: "存储根位置与占用清单、外部目录纳管入口、备份校验与隔离恢复演练。",
  },
  {
    id: "w3cap",
    label: "能力开关",
    duty: "L0 只读快速开关、L1 可写 AI 帮配、L2 危险/外部执行人工确认矩阵（与「协作与存储治理 → 三层开关」同源）。",
  },
  {
    id: "w3probe",
    label: "设备与 Agent",
    duty: "按设备探测并查看 Agent 接入状态、复制接入提示词，或配置连接新设备。",
  },
  {
    id: "security",
    label: "权限与审计",
    duty: "模拟测试权限、管理授权规则并查看安全审计日志。",
  },
  {
    id: "prefs",
    label: "交互偏好",
    duty: "调整界面主题、界面字号、免打扰与自动代答。",
  },
  {
    id: "health",
    label: "健康检查与备份",
    duty: "检查数据完整性与哈希链，管理旧版快速/全量备份（三判据真备份在存储备份中心）。",
  },
  { id: "self", label: "超级肥鱼", duty: "唤醒她、批量授权与调整她的能力开关。" },
  {
    id: "about",
    label: "关于",
    duty: "查看插件版本、运行环境与数据目录。",
  },
];

type SettingsGroupKey = "group-general" | "group-companion" | "group-devices" | "group-access" | "group-data" | "group-backup";

/** 左侧导航的 6 大语义组（只影响视觉归类；组内仍是原有 12 个分区 key，深链与持久化不变）。 */
const GROUPS: readonly { readonly key: SettingsGroupKey; readonly title: string; readonly ids: readonly SettingsModuleId[] }[] = [
  { key: "group-general", title: "通用与外观", ids: ["prefs", "about"] },
  { key: "group-companion", title: "超级肥鱼与伙伴", ids: ["self"] },
  { key: "group-devices", title: "模型与设备", ids: ["w3probe", "models"] },
  { key: "group-access", title: "能力与权限", ids: ["w3cap", "security"] },
  { key: "group-data", title: "资料与存储", ids: ["storage", "w3center", "w24gov"] },
  { key: "group-backup", title: "备份与健康", ids: ["health"] },
];

const SEARCH_RESULT_LIMIT = 12;

const SETTINGS_OVERVIEW_PATH = "/settings/overview";
const LLM_MODELS_PATH = "/llm/models";

function dbTone(present: boolean | undefined): Tone {
  return present === undefined ? "neutral" : present ? "ok" : "danger";
}

/** 模块搜索词：label / duty / id 加少量口语别名。 */
function moduleHaystack(m: SettingsModuleMeta): string {
  return [
    m.label,
    m.duty,
    m.id,
    m.id === "w3probe" ? "自动探测 连接 环境 运行时 节点 帮配" : "",
    m.id === "self" ? "桌宠 主页 唤醒 批量授权" : "",
    m.id === "prefs" ? "浅色 深色 跟随 DSH 主题 字号 字体 大小 舒适 大号 特大" : "",
  ].join(" ").toLowerCase();
}

function isSubTabAllowed(value: string): value is GovTabId {
  return value === "capability" || value === "tiers" || value === "truth" || value === "patrol";
}

export function SettingsPage(props: {
  /** Keep-Alive gate: a hidden page issues zero requests (no polling, no catalog walk). */
  readonly isActive?: boolean;
  /** External deep-link target (e.g. 「记忆与知识 → 前往重绑目录」 jumps to `storage`). */
  readonly requestedGroup?: SettingsGroupId | string | null;
  /** S01 壳层设置深链：目标分区与页内锚点（右栏设置域包负责实际消费/滚动高亮；此处只声明契约）。 */
  readonly requestedSection?: string | null;
  readonly requestedAnchor?: string | null;
  /** S01 壳层递增序号：同一分区/锚点重复派发时也视为一次新的跳转意图。 */
  readonly navSeq?: number;
  readonly onRequestedGroupHandled?: () => void;
  readonly companion?: ReactNode;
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
  const sfNav = useSuperfishNavigator();
  const fontSize = useTypographySize();
  const requestedGroup = typeof props.requestedGroup === "string" ? props.requestedGroup : null;
  const resolveModuleId = (raw: string | null | undefined): SettingsModuleId | null => {
    const value = (raw ?? "").trim();
    if (!value) return null;
    const direct = MODULES.find((m) => m.id === value);
    if (direct) return direct.id;
    const found = GROUPS.find((g) => g.key === value || g.title === value);
    if (!found) return null;
    if (!props.companion) return found.ids.find((id) => id !== "self") ?? null;
    return found.ids[0] ?? null;
  };
  const initialGroup: SettingsModuleId = resolveModuleId(requestedGroup) ?? uiMemory.lastSettingsGroup;

  const [group, setGroup] = useState<SettingsModuleId>(initialGroup);
  const [visitedGroups, setVisitedGroups] = useState<ReadonlySet<SettingsModuleId>>(
    () => new Set<SettingsModuleId>([initialGroup]),
  );
  const { notice, setNotice, error, setError } = useFeedback();
  const [showTechIds, setShowTechIds] = useState(false);
  const [query, setQuery] = useState("");
  const [searchDismissed, setSearchDismissed] = useState(false);
  const [reqGovTab, setReqGovTab] = useState<GovTabId | null>(null);
  const [reqStorageSection, setReqStorageSection] = useState<number | null>(null);
  const [reqTier, setReqTier] = useState<TierKey | null>(null);
  const [jump, setJump] = useState<{ readonly group: SettingsModuleId; readonly anchor: string; readonly seq: number } | null>(null);
  const jumpSeqRef = useRef(0);
  const handledNavSeqRef = useRef<number | undefined>(undefined);
  const skipResetForRef = useRef<SettingsModuleId | null>(null);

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

  // Keep the module theme store in step with the shared overview query.
  useEffect(() => {
    if (data?.prefs) hydrateThemeFromOverview(data.prefs);
  }, [data?.prefs]);

  const changeThemeMode = useCallback(
    (mode: ThemeMode): void => {
      applyThemeMode(mode);
      onThemeModeChange(mode);
    },
    [onThemeModeChange],
  );

  // Lazy-mount once, then keep alive so returning to a group is instant.
  useEffect(() => {
    if (group !== "w24gov" && group !== "w3center" && group !== "w3cap" && group !== "w3probe" && group !== "self") {
      uiMemory.lastSettingsGroup = group;
    }
    setVisitedGroups((prev) => (prev.has(group) ? prev : new Set<SettingsModuleId>([...prev, group])));
  }, [group]);

  // External deep-link (e.g. from the knowledge-base root-missing banner).
  useEffect(() => {
    if (!requestedGroup) return;
    const target = resolveModuleId(requestedGroup);
    if (target) {
      setQuery("");
      setSearchDismissed(false);
      setGroup(target);
    }
    onRequestedGroupHandled?.();
    // resolveModuleId 依赖 props.companion；只跟随外部深链值变化即可。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onRequestedGroupHandled, requestedGroup]);

  // Keep the shell palette in sync with the persisted preference (first read only).
  const persistedThemeMode = data?.prefs?.themeMode;
  useEffect(() => {
    if (themeHydratedRef.current) return;
    if (persistedThemeMode !== "auto" && persistedThemeMode !== "light" && persistedThemeMode !== "dark") return;
    themeHydratedRef.current = true;
    changeThemeMode(persistedThemeMode);
  }, [changeThemeMode, persistedThemeMode]);

  const handleReload = useCallback(async (): Promise<void> => {
    await reloadSettings();
    if (visitedGroups.has("models")) await modelsQuery.refresh();
  }, [modelsQuery, reloadSettings, visitedGroups]);

  const refreshAll = (): void => {
    setNotice(null);
    void handleReload();
  };

  const bannerError = error ?? settingsQuery.error;
  const refreshing = settingsQuery.isValidating;
  const activeModule = MODULES.find((m) => m.id === group) ?? MODULES[0]!;
  const healthOk = props.health ? props.health.ok : null;
  const backups = data?.backups ?? [];

  /** Keep-alive slot: mounted once, hidden with `display` + `hidden` so no request re-fires. */
  const groupStyle = (id: SettingsModuleId): { display: "flex" | "none"; flexDirection: "column"; gap: number } => ({
    display: group === id ? "flex" : "none",
    flexDirection: "column",
    gap: 12,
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
            {" · "}
            {`${fontSize}px`}
          </>
        );
      case "health":
        return (
          <>
            <span style={{ display: "inline-block", marginRight: 4, verticalAlign: "middle" }}>
              <StatusDot tone={healthOk === null ? "neutral" : healthOk ? "ok" : "danger"} />
            </span>
            {healthOk === null ? <SfLoading variant="compact" label="读取中" /> : healthOk ? "状态正常" : "存在异常"}
            {" · "}
            <span className="sf-mono">{backups.length}</span>
            {" 快照"}
          </>
        );
      default:
        return null;
    }
  };

  const groupIcon: Readonly<Record<SettingsModuleId, Parameters<typeof Glyph>[0]["name"]>> = {
    self: "pulse", executors: "executors", models: "branch", storage: "storage", w24gov: "book",
    w3center: "folder", w3cap: "target", w3probe: "link", security: "security", prefs: "prefs",
    health: "pulse", about: "about",
  };

  const trimmedQuery = query.trim();
  const terms = queryTerms(query);
  const searching = trimmedQuery.length > 0 && !searchDismissed;
  const filtering = trimmedQuery.length > 0 && !searchDismissed;
  const moduleMatches = terms.length === 0 ? [] : MODULES.filter((m) => {
    if (m.id === "self" && !props.companion) return false;
    const hay = moduleHaystack(m);
    return terms.every((term) => hay.includes(term));
  });
  const itemMatches = searchSettingItems(query, { includeSelf: Boolean(props.companion) });
  const visibleItems = itemMatches.slice(0, SEARCH_RESULT_LIMIT);
  const partnerGuide = isPartnerGuideQuery(query);

  const settingsRef = useRef<HTMLDivElement>(null);

  /** 跳到某个设置子项：切分区 → 切二级子页签 → 滚动并高亮。 */
  const jumpToItem = (item: SettingSearchItem): void => {
    const target = item.group as SettingsModuleId;
    if (item.group === "self" && !props.companion) return;
    if (typeof item.storageSection === "number") setReqStorageSection(item.storageSection);
    if (item.govTab) setReqGovTab(item.govTab);
    if (item.tierTab) setReqTier(item.tierTab);
    skipResetForRef.current = target;
    setSearchDismissed(true);
    setGroup(target);
    setJump({ group: target, anchor: item.anchor, seq: ++jumpSeqRef.current });
  };

  /** 处理壳层/其它页面发来的设置深链（`{type:"settings", section, anchor}`）。 */
  const applySection = (section: string, anchor: string | null): boolean => {
    const raw = section.trim();
    if (!raw) return false;
    let target = resolveModuleId(raw);
    const subItem = anchor ? findSettingItemByAnchor(anchor) : undefined;
    if (subItem) {
      if (subItem.group === "self" && !props.companion) return false;
      target = subItem.group as SettingsModuleId;
      if (typeof subItem.storageSection === "number") setReqStorageSection(subItem.storageSection);
      if (subItem.govTab) setReqGovTab(subItem.govTab);
      if (subItem.tierTab) setReqTier(subItem.tierTab);
    }
    const jumpAnchor = anchor || (subItem ? subItem.anchor : null);
    if (!target) return false;
    skipResetForRef.current = jumpAnchor ? target : null;
    setSearchDismissed(true);
    setGroup(target);
    if (jumpAnchor) {
      setJump({ group: target, anchor: jumpAnchor, seq: ++jumpSeqRef.current });
    } else if (target === group) {
      // 同分区纯深链不会触发 [group] 回顶 effect：直接归零当前滚动容器，避免停在上次偏移。
      const view = settingsRef.current?.closest(".sf-view");
      if (view) view.scrollTop = 0;
      const content = settingsRef.current?.querySelector(".sf-sys-panel");
      if (content) content.scrollTop = 0;
    }
    onRequestedGroupHandled?.();
    return true;
  };
  const applySectionRef = useRef(applySection);
  applySectionRef.current = applySection;

  // S01 壳层设置深链：消费 requestedSection / requestedAnchor / navSeq（一个 navSeq 只处理一次）。
  useEffect(() => {
    const section = typeof props.requestedSection === "string" ? props.requestedSection.trim() : "";
    if (!section) return;
    if (typeof props.navSeq === "number") {
      if (handledNavSeqRef.current === props.navSeq) return;
      handledNavSeqRef.current = props.navSeq;
    }
    applySectionRef.current(section, props.requestedAnchor ?? null);
  }, [props.navSeq, props.requestedAnchor, props.requestedSection]);

  // 切分区时回到顶部；深链/搜索跳转则跳过重置，交给下面的锚点滚动。
  useEffect(() => {
    if (!isActive) return;
    const skipping = skipResetForRef.current === group;
    skipResetForRef.current = null;
    if (!skipping) {
      const view = settingsRef.current?.closest(".sf-view");
      if (view) view.scrollTop = 0;
      const content = settingsRef.current?.querySelector(".sf-sys-panel");
      if (content) content.scrollTop = 0;
    }
    const nav = settingsRef.current?.querySelector("nav");
    const active = nav?.querySelector<HTMLElement>("[aria-current]");
    if (active) {
      try { active.scrollIntoView({ block: "nearest" }); } catch { /* 非浏览器环境没有 scrollIntoView */ }
    }
  }, [group, isActive]);

  // 锚点滚动 + 高亮：立即查一次；条件挂载/慢接口返回后由 MutationObserver 触发重查并清理，墙钟超时兜底。
  useEffect(() => {
    if (!jump || group !== jump.group) return;
    const root = settingsRef.current;
    const observeTarget: Node | null = root ?? (typeof document !== "undefined" ? document.documentElement : null);
    let cancelled = false;
    let observer: MutationObserver | null = null;
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    let flashTimer: ReturnType<typeof setTimeout> | undefined;
    let flashed: HTMLElement | null = null;
    const clearFlash = (): void => {
      if (!flashed) return;
      flashed.classList.remove("sf-setting-flash");
      flashed.removeAttribute("data-setting-flash");
      flashed = null;
    };
    const stopWaiting = (): void => {
      if (observer) { observer.disconnect(); observer = null; }
      if (waitTimer) { clearTimeout(waitTimer); waitTimer = undefined; }
    };
    const attempt = (): boolean => {
      if (cancelled) return true;
      let el: HTMLElement | null = null;
      if (root) {
        const safe = jump.anchor.replace(/["\\]/g, "\\$&");
        // 优先在当前目标分组的保活槽内查，避免命中其它分组里隐藏保留的同名副本；无槽位（如 self）时回退 root。
        const slot = root.querySelector<HTMLElement>(`[data-group-slot="${jump.group}"]`);
        const found = slot?.querySelector<HTMLElement>(`[data-setting-anchor="${safe}"], [id="${safe}"]`)
          ?? root.querySelector<HTMLElement>(`[data-setting-anchor="${safe}"], [id="${safe}"]`);
        if (found && !found.closest("[hidden]")) el = found;
      }
      if (!el) return false;
      stopWaiting();
      flashed = el;
      try { el.scrollIntoView({ behavior: "smooth", block: "center" }); } catch { /* jsdom 没有 scrollIntoView */ }
      el.classList.add("sf-setting-flash");
      el.setAttribute("data-setting-flash", "1");
      // 只聚焦锚点容器本身，绝不自动聚焦内部第一个按钮（避免回车误触「唤醒」「测试连接」等动作）。
      if (!el.hasAttribute("tabindex") && !el.matches("input,button,select,textarea,a[href]")) {
        el.setAttribute("tabindex", "-1");
      }
      try { el.focus({ preventScroll: true }); } catch { /* 不可聚焦时忽略 */ }
      flashTimer = setTimeout(() => { if (flashed === el) clearFlash(); }, 2000);
      return true;
    };
    const hit = attempt();
    if (!hit && !cancelled) {
      if (typeof MutationObserver !== "undefined" && observeTarget) {
        observer = new MutationObserver(() => { attempt(); });
        observer.observe(observeTarget, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden"] });
      }
      waitTimer = setTimeout(() => { stopWaiting(); }, 8000);
    }
    return () => {
      cancelled = true;
      stopWaiting();
      if (flashTimer) clearTimeout(flashTimer);
      clearFlash();
    };
  }, [group, jump]);

  /** 头像与立绘在伙伴详情里设置；这里只切到五页壳的「职能（伙伴）」页签，不经过空 botId 的 visit。 */
  const goPartnerRoster = (): void => {
    if (typeof document !== "undefined") {
      const tab = document.querySelector<HTMLButtonElement>('.n1-shell-tabs [role="tab"][aria-controls$="-panel-bot"]');
      if (tab) {
        tab.click();
        return;
      }
    }
    sfNav.navigate({ type: "bot", botId: "", tab: "overview" });
  };

  const headerCommit = shortGitCommit(props.health?.build?.gitCommit);
  const headerVersion = props.health?.pluginVersion
    ? `v${props.health.pluginVersion}${headerCommit ? ` · ${headerCommit}` : ""}`
    : "版本未提供";

  const resetSearch = (): void => {
    setQuery("");
    setSearchDismissed(false);
  };

  return (
    <div className="sf-page sf-registry" ref={settingsRef}>
      <style>{settingsStyles}</style>
      <div className="sf-registry-tools">
        <SfButton variant="ghost" size="sm" onClick={() => setGroup("health")} title={headerVersion}
          icon={<StatusDot tone={dbTone(healthOk ?? undefined)} />}>
          {healthOk === null ? "正在读取…" : healthOk ? "系统正常" : "需要检查"}
        </SfButton>
        <span className="sf-tools-spacer" />
        <SfButton variant="secondary" size="sm" loading={refreshing} icon={<Glyph name="refresh" size={16} />} onClick={refreshAll}>
          刷新配置
        </SfButton>
      </div>
      <section className="sf-sys">
        <aside className="sf-config-index">
          <label className="sf-config-search"><Glyph name="search" size={16} /><SfInput type="search" aria-label="查找设置" placeholder="查找设置" value={query}
            onChange={(e) => { setQuery(e.target.value); setSearchDismissed(false); }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Enter") {
                if (visibleItems[0]) { e.preventDefault(); jumpToItem(visibleItems[0]); }
                else if (moduleMatches[0]) { e.preventDefault(); resetSearch(); setGroup(moduleMatches[0].id); }
              }
              if (e.key === "Escape") resetSearch();
            }} /></label>
          {searching && (
            <div className="sf-config-results" aria-label="设置项搜索结果">
              {partnerGuide && (
                <div className="sf-setting-guide" role="note">
                  <span>头像与立绘不在系统设置里，在伙伴详情中设置。</span>
                  <SfButton size="sm" onClick={() => goPartnerRoster()}>前往伙伴页</SfButton>
                </div>
              )}
              {visibleItems.length > 0 && (
                <div className="sf-setting-hits" role="listbox" aria-label="匹配的设置项">
                  {visibleItems.map((item) => (
                    <button key={item.id} type="button" role="option" aria-selected={false} className="sf-setting-hit" onClick={() => jumpToItem(item)}>
                      <strong>{item.title}</strong>
                      <span>{SETTING_GROUP_SECTION_LABEL[item.group] ?? ""} · {SETTING_GROUP_LABEL[item.group] ?? item.group}</span>
                    </button>
                  ))}
                </div>
              )}
              {itemMatches.length > SEARCH_RESULT_LIMIT && (
                <p className="sf-setting-more">还有 {itemMatches.length - SEARCH_RESULT_LIMIT} 条，继续输入缩小范围</p>
              )}
              {moduleMatches.length > 0 && (
                <div className="sf-setting-modules">
                  <div className="sf-config-group-title">相关分区</div>
                  {moduleMatches.map((m) => (
                    <button key={m.id} type="button" className="sf-setting-module" onClick={() => { resetSearch(); setGroup(m.id); }}>
                      <Glyph name={groupIcon[m.id]} size={18} /><span>{m.label}</span>
                    </button>
                  ))}
                </div>
              )}
              {itemMatches.length === 0 && moduleMatches.length === 0 && !partnerGuide && (
                <p className="sf-setting-more">没有找到匹配的设置项。</p>
              )}
              {trimmedQuery.length > 0 && (
                <SfButton size="sm" onClick={resetSearch}>清空搜索</SfButton>
              )}
            </div>
          )}
          <nav aria-label="设置分组">
            {GROUPS.map((g) => {
              const items = g.ids
                .filter((id) => (filtering ? moduleMatches.some((m) => m.id === id) : (id !== "self" || props.companion)))
                .map((id) => MODULES.find((m) => m.id === id)!)
                .filter(Boolean);
              if (items.length === 0) return null;
              return (
                <div className="sf-config-group" key={g.key}>
                  <div className="sf-config-group-title">{g.title}</div>
                  {items.map((m) => (
                    <button key={m.id} className="sf-module" type="button" aria-label={m.label} title={m.duty} aria-current={group === m.id ? "page" : undefined}
                      onClick={() => { resetSearch(); setGroup(m.id); }}>
                      <Glyph name={groupIcon[m.id]} size={19} />
                      <span>{m.label}</span>
                    </button>
                  ))}
                </div>
              );
            })}
            {filtering && moduleMatches.length === 0 && (
              <SfButton size="sm" onClick={resetSearch}>清空搜索</SfButton>
            )}
          </nav>
        </aside>
        <section className="sf-sys-panel" aria-label={activeModule.label}>
          <header>
            <div><h2>{activeModule.label} <small>{group === "about" ? headerVersion : group === "w3probe" || group === "w3center" ? null : telemetry(group)}</small></h2><p>{activeModule.duty}</p></div>
          </header>
          {bannerError && (
            <Feedback
              key={bannerError.code}
              tone="danger"
              heading="设置读取或保存失败"
              code={bannerError.code}
              message={bannerError.message}
              persistent
              onDismiss={() => setError(null)}
            >
              <SfButton size="sm" variant="secondary" onClick={() => { setError(null); void handleReload(); }}>
                重新读取
              </SfButton>
            </Feedback>
          )}
          {notice && !bannerError && (
            <Feedback key={notice.id} id={notice.id} tone="ok" message={notice.message} onDismiss={() => setNotice(null)} />
          )}

          <div className="sf-config-content">
            {group === "self" && props.companion && (
              <div className="sf-self-host" data-setting-anchor="self-config" data-group-slot="self">{props.companion}</div>
            )}
            {visitedGroups.has("executors") && (
              <div style={groupStyle("executors")} hidden={group !== "executors"} data-group-slot="executors">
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
              <div style={groupStyle("models")} hidden={group !== "models"} data-group-slot="models">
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
              <div style={groupStyle("storage")} hidden={group !== "storage"} data-group-slot="storage">
                <StorageCorpusSection
                  isActive={isActive && group === "storage"}
                  requestedSection={reqStorageSection}
                  onRequestedSectionHandled={() => setReqStorageSection(null)}
                  onOverviewChanged={onOverviewChanged}
                  onError={setError}
                  onNotice={setNotice}
                />
              </div>
            )}

            {visitedGroups.has("w24gov") && (
              <div style={groupStyle("w24gov")} hidden={group !== "w24gov"} data-group-slot="w24gov">
                <GovernanceSection
                  isActive={isActive && group === "w24gov"}
                  requestedTab={reqGovTab}
                  onRequestedTabHandled={() => setReqGovTab(null)}
                />
              </div>
            )}

            {visitedGroups.has("w3center") && (
              <div style={groupStyle("w3center")} hidden={group !== "w3center"} data-group-slot="w3center">
                <SfButton size="sm" onClick={() => setGroup("health")}>
                  前往健康检查与旧版快速/全量备份
                </SfButton>
                <StorageCenterSection
                  isActive={isActive && group === "w3center"}
                  onOpenGroup={(id, subTab) => {
                    const target = resolveModuleId(id);
                    if (!target) return;
                    setGroup(target);
                    if (id === "w24gov" && typeof subTab === "string" && isSubTabAllowed(subTab)) setReqGovTab(subTab);
                  }}
                />
              </div>
            )}

            {visitedGroups.has("w3cap") && (
              <div style={groupStyle("w3cap")} hidden={group !== "w3cap"} data-group-slot="w3cap">
                <CapabilityTierPanel
                  isActive={isActive && group === "w3cap"}
                  requestedTier={reqTier}
                  onRequestedTierHandled={() => setReqTier(null)}
                />
              </div>
            )}

            {visitedGroups.has("w3probe") && (
              <div style={groupStyle("w3probe")} hidden={group !== "w3probe"} data-group-slot="w3probe">
                <DeviceAgentBoard isActive={isActive && group === "w3probe"} onOpenSecurity={() => setGroup("security")} />
              </div>
            )}

            {visitedGroups.has("security") && (
              <div style={groupStyle("security")} hidden={group !== "security"} data-group-slot="security">
                <div id="bot-policy-panel" data-setting-anchor="bot-policy-panel">
                  <PoliciesSection
                    policies={data?.policies ?? []}
                    showTechIds={showTechIds}
                    onShowTechIdsChange={setShowTechIds}
                    onReload={handleReload}
                    onError={setError}
                    onNotice={setNotice}
                  />
                </div>
                <AuditsSection audits={data?.audits ?? []} showTechIds={showTechIds} />
              </div>
            )}

            {visitedGroups.has("prefs") && (
              <div style={groupStyle("prefs")} hidden={group !== "prefs"} data-group-slot="prefs">
                <PrefsSection
                  prefs={data?.prefs ?? null}
                  themeMode={themeMode}
                  onThemeModeChange={changeThemeMode}
                  onReload={handleReload}
                  onError={setError}
                  onNotice={setNotice}
                />
              </div>
            )}

            {visitedGroups.has("about") && (
              <div style={groupStyle("about")} hidden={group !== "about"} data-group-slot="about">
                <AboutSection
                  health={props.health}
                  doctor={props.doctor}
                  doctorError={props.doctorError}
                />
              </div>
            )}

            {visitedGroups.has("health") && (
              <div style={groupStyle("health")} hidden={group !== "health"} data-group-slot="health">
                <SfButton size="sm" onClick={() => setGroup("w3center")}>
                  前往三判据真备份与隔离恢复演练
                </SfButton>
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
              <div className="sf-mono" style={{ fontSize: 15, color: "var(--sf-ink-2)" }}>
                <SfLoading variant="block" label="正在读取设置…" />
              </div>
            )}
          </div>
        </section>
      </section>
    </div>
  );
}
