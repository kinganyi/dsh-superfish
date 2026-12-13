/**
 * SuperFish v2.5 `设置` Tab — 100% Natural Chinese 6-Group Unified Settings Shell.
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
import {
  fetchSuperfish,
  type DoctorDto,
  type HealthDto,
  type LlmModelsCatalogDto,
  type SettingsOverviewDto,
} from "../api.ts";
import { ErrorBanner, NoticeBanner, SectionHeader } from "../components/Primitives.tsx";
import type { ThemeMode } from "../theme.ts";
import { AuditsSection } from "./settings/AuditsSection.tsx";
import { ExecutorsSection } from "./settings/ExecutorsSection.tsx";
import { HealthBackupSection } from "./settings/HealthBackupSection.tsx";
import { ModelsBudgetSection } from "./settings/ModelsBudgetSection.tsx";
import { PoliciesSection } from "./settings/PoliciesSection.tsx";
import { PrefsSection } from "./settings/PrefsSection.tsx";
import { StorageCorpusSection } from "./settings/StorageCorpusSection.tsx";

type SettingsGroupId = "models" | "executors" | "storage" | "prefs" | "security" | "health";

const GROUPS: ReadonlyArray<{ readonly id: SettingsGroupId; readonly label: string; readonly desc: string }> = [
  { id: "models", label: "模型与并发", desc: "后台并发上限与按供应商分组的模型路由" },
  { id: "executors", label: "对外执行器与指挥", desc: "CLI 探测、策略干跑测试、外发人工审批与主脑预设" },
  { id: "storage", label: "存储与语料", desc: "托管目录迁移、四层分层水位、多宿主采集与外部令牌" },
  { id: "prefs", label: "外观与轻触点偏好", desc: "主题、静默免打扰与偏好自动代答" },
  { id: "security", label: "权限与安全审计", desc: "6 层策略试算、中文授权管理与四格留痕审计" },
  { id: "health", label: "系统健康与备份", desc: "三库状态、全量哈希链核验与分层在线热备份" },
];

export function SettingsPage(props: {
  readonly health: HealthDto | null;
  readonly doctor: DoctorDto | null;
  readonly doctorError?: string | null;
  readonly themeMode: ThemeMode;
  readonly onThemeModeChange: (mode: ThemeMode) => void;
  readonly verifyingChain: boolean;
  readonly onVerifyChain: () => void;
  readonly onOverviewChanged?: () => void;
}): ReactNode {
  const [group, setGroup] = useState<SettingsGroupId>("executors");
  const [data, setData] = useState<SettingsOverviewDto | null>(null);
  const [llmCatalog, setLlmCatalog] = useState<LlmModelsCatalogDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingModels, setLoadingModels] = useState(false);
  const [error, setError] = useState<{ readonly code: string; readonly message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [showTechIds, setShowTechIds] = useState(false);

  const { onThemeModeChange, onOverviewChanged } = props;

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setLoadingModels(true);
    setError(null);
    const [res, modelsRes] = await Promise.all([
      fetchSuperfish<SettingsOverviewDto>("/settings/overview"),
      fetchSuperfish<LlmModelsCatalogDto>("/llm/models"),
    ]);
    setLoadingModels(false);
    if (modelsRes.ok) {
      setLlmCatalog(modelsRes.data);
    }
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      setLoading(false);
      return;
    }
    setData(res.data);
    if (
      res.data.prefs.themeMode === "auto"
      || res.data.prefs.themeMode === "light"
      || res.data.prefs.themeMode === "dark"
    ) {
      onThemeModeChange(res.data.prefs.themeMode);
    }
    setLoading(false);
  }, [onThemeModeChange]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <SectionHeader
        title="设置"
        subtitle="集中管理模型路由与并发、对外执行器与旗舰主脑、托管存储迁移与全域语料、界面偏好、安全审计及分层在线热备份。"
      />

      {error && <ErrorBanner code={error.code} message={error.message} onRetry={() => void loadSettings()} />}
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

        {/* Right Detail Workspace */}
        <section style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}>
          {group === "models" && (
            <ModelsBudgetSection
              budgets={data?.budgets ?? []}
              deciders={data?.deciders ?? []}
              llmCatalog={llmCatalog}
              loadingModels={loadingModels}
              onReload={loadSettings}
              onError={setError}
              onNotice={setNotice}
            />
          )}

          {group === "executors" && (
            <ExecutorsSection
              executors={data?.executors ?? []}
              onReload={loadSettings}
              onOverviewChanged={onOverviewChanged}
              onError={setError}
              onNotice={setNotice}
            />
          )}

          {group === "storage" && (
            <StorageCorpusSection
              onOverviewChanged={onOverviewChanged}
              onError={setError}
              onNotice={setNotice}
            />
          )}

          {group === "prefs" && (
            <PrefsSection
              prefs={data?.prefs ?? null}
              themeMode={props.themeMode}
              onThemeModeChange={onThemeModeChange}
              onReload={loadSettings}
              onError={setError}
              onNotice={setNotice}
            />
          )}

          {group === "security" && (
            <>
              <PoliciesSection
                policies={data?.policies ?? []}
                showTechIds={showTechIds}
                onShowTechIdsChange={setShowTechIds}
                onReload={loadSettings}
                onError={setError}
                onNotice={setNotice}
              />
              <AuditsSection
                audits={data?.audits ?? []}
                showTechIds={showTechIds}
              />
            </>
          )}

          {group === "health" && (
            <HealthBackupSection
              health={props.health}
              doctor={props.doctor}
              doctorError={props.doctorError}
              verifyingChain={props.verifyingChain}
              onVerifyChain={props.onVerifyChain}
              backups={data?.backups ?? []}
              onReload={loadSettings}
              onError={setError}
              onNotice={setNotice}
            />
          )}

          {loading && !data && (
            <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>正在加载设置项…</div>
          )}
        </section>
      </div>
    </div>
  );
}
