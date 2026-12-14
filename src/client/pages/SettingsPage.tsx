/**
 * SuperFish v2.6 `设置` Tab — 100% Natural Chinese 6-Group Unified Settings Shell.
 *
 * v2.6 performance contract:
 *  - `/settings/overview` is the only first-paint request and it is served from
 *    the shared module cache (usually a 0ms hit, because the shell already read
 *    the same key for the theme preference).
 *  - `/llm/models` is completely decoupled: it is a per-provider serial host walk,
 *    so it only loads after the human opens 「模型与并发」 and then lives in a
 *    120s SWR entry. A slow provider can never block any settings group again.
 *  - The 6 groups are lazy-mounted and then kept alive (`display` toggling), so
 *    returning to 「存储与语料」 keeps its reconcile/relocation state instead of
 *    re-firing four requests.
 *
 * Modularized into 6 domain sections under `src/client/pages/settings/`:
 *  1. `ModelsBudgetSection` — concurrency budgets & provider-grouped ModelPicker routing
 *  2. `ExecutorsSection` — flagship preset, CLI probe, dry-run & inline-confirmed delete
 *  3. `StorageCorpusSection` — managed storage relocation, 4-tier watermark, adapters & tokens
 *  4. `PrefsSection` — theme sync, quiet mode & preference auto-answer
 *  5. `PoliciesSection` + `AuditsSection` — 6-layer policy evaluator, grants & 4-field audit
 *  6. `HealthBackupSection` — 3-DB health, hash-chain verification & tiered online hot backup
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { type DoctorDto, type HealthDto, type LlmModelsCatalogDto, type SettingsOverviewDto } from "../api.ts";
import { uiMemory } from "../cache.ts";
import { ErrorBanner, NoticeBanner, SectionHeader } from "../components/Primitives.tsx";
import { useSwrSuperfish } from "../hooks/useSwrSuperfish.ts";
import type { ThemeMode } from "../theme.ts";
import { AuditsSection } from "./settings/AuditsSection.tsx";
import { ExecutorsSection } from "./settings/ExecutorsSection.tsx";
import { HealthBackupSection } from "./settings/HealthBackupSection.tsx";
import { ModelsBudgetSection } from "./settings/ModelsBudgetSection.tsx";
import { PoliciesSection } from "./settings/PoliciesSection.tsx";
import { PrefsSection } from "./settings/PrefsSection.tsx";
import { StorageCorpusSection } from "./settings/StorageCorpusSection.tsx";

export type SettingsGroupId = "models" | "executors" | "storage" | "prefs" | "security" | "health";

const GROUPS: ReadonlyArray<{ readonly id: SettingsGroupId; readonly label: string; readonly desc: string }> = [
  { id: "models", label: "模型与并发", desc: "后台并发上限与按供应商分组的模型路由" },
  { id: "executors", label: "对外执行器与指挥", desc: "CLI 探测、策略干跑测试、外发人工审批与主脑预设" },
  { id: "storage", label: "存储与语料", desc: "托管目录迁移、四层分层水位、多宿主采集与外部令牌" },
  { id: "prefs", label: "外观与轻触点偏好", desc: "主题、静默免打扰与偏好自动代答" },
  { id: "security", label: "权限与安全审计", desc: "6 层策略试算、中文授权管理与四格留痕审计" },
  { id: "health", label: "系统健康与备份", desc: "三库状态、全量哈希链核验与分层在线热备份" },
];

const SETTINGS_OVERVIEW_PATH = "/settings/overview";
const LLM_MODELS_PATH = "/llm/models";

export function SettingsPage(props: {
  /** Keep-Alive gate: hidden groups / catalogs issue no requests. */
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

  const { onThemeModeChange, onOverviewChanged, onRequestedGroupHandled } = props;

  // `/settings/overview`: shared with the shell's theme hydration → 0ms on open.
  const settingsQuery = useSwrSuperfish<SettingsOverviewDto>(SETTINGS_OVERVIEW_PATH, {
    enabled: isActive,
    staleTimeMs: 30_000,
  });
  // `/llm/models`: own slow lane, only after the human opens 「模型与并发」.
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

  // Keep the shell theme in sync with the persisted preference.
  const persistedThemeMode = data?.prefs?.themeMode;
  useEffect(() => {
    if (persistedThemeMode === "auto" || persistedThemeMode === "light" || persistedThemeMode === "dark") {
      onThemeModeChange(persistedThemeMode);
    }
  }, [onThemeModeChange, persistedThemeMode]);

  const handleReload = useCallback(async (): Promise<void> => {
    await reloadSettings();
    if (visitedGroups.has("models")) await modelsQuery.refresh();
  }, [modelsQuery, reloadSettings, visitedGroups]);

  const bannerError = error ?? settingsQuery.error;
  const groupStyle = (id: SettingsGroupId): { display: "flex" | "none"; flexDirection: "column"; gap: number } => ({
    display: group === id ? "flex" : "none",
    flexDirection: "column",
    gap: 12,
  });

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <SectionHeader
        title="设置"
        subtitle="集中管理模型路由与并发、对外执行器与旗舰主脑、托管存储迁移与全域语料、界面偏好、安全审计及分层在线热备份。"
      />

      {bannerError && (
        <ErrorBanner code={bannerError.code} message={bannerError.message} onRetry={() => void handleReload()} />
      )}
      {notice && <NoticeBanner message={notice} onDismiss={() => setNotice(null)} />}

      <div className="sf-split">
        {/* Left Navigation Groups */}
        <aside
          className="sf-card"
          role="tablist"
          aria-label="设置分组导航"
          style={{ padding: 10, display: "flex", flexDirection: "column", gap: 4 }}
        >
          {GROUPS.map((g) => (
            <button
              key={g.id}
              type="button"
              role="tab"
              aria-selected={group === g.id}
              className="sf-list-item"
              data-active={group === g.id ? "true" : "false"}
              onClick={() => setGroup(g.id)}
            >
              <strong style={{ fontSize: 13.5 }}>{g.label}</strong>
              <span style={{ fontSize: 11.5, color: "var(--sf-ink-3)" }}>{g.desc}</span>
            </button>
          ))}
        </aside>

        {/* Right Detail Workspace — lazy-mounted, then kept alive */}
        <section style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}>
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

          {visitedGroups.has("prefs") && (
            <div style={groupStyle("prefs")}>
              <PrefsSection
                prefs={data?.prefs ?? null}
                themeMode={props.themeMode}
                onThemeModeChange={onThemeModeChange}
                onReload={handleReload}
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

          {visitedGroups.has("health") && (
            <div style={groupStyle("health")}>
              <HealthBackupSection
                health={props.health}
                doctor={props.doctor}
                doctorError={props.doctorError}
                verifyingChain={props.verifyingChain}
                onVerifyChain={props.onVerifyChain}
                backups={data?.backups ?? []}
                onReload={handleReload}
                onError={setError}
                onNotice={setNotice}
              />
            </div>
          )}

          {data === null && !bannerError && (
            <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
              正在加载设置项…（模型目录不参与首屏，绝不会拖慢这里）
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
