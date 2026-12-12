/**
 * SuperFish v2.1 Main Console Shell (5 Conventional Chinese Tabs).
 *
 * Tabs:
 *   1. 项目 (projects)
 *   2. BOT 与职能 (bots)
 *   3. 记忆与知识 (memory)
 *   4. 进化 (evolution)
 *   5. 设置 (settings — includes live System Health & Diagnostics)
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  type DoctorDto,
  type HealthDto,
  type OverviewDto,
} from "./api.ts";
import {
  Badge,
  ErrorBanner,
  StatusDot,
} from "./components/Primitives.tsx";
import {
  detectDshDarkMode,
  resolvePalette,
  SCOPED_PANEL_CSS,
  tokensToCssVars,
  type ThemeMode,
} from "./theme.ts";
import { ProjectsPage } from "./pages/ProjectsPage.tsx";
import { BotsFunctionsPage } from "./pages/BotsFunctionsPage.tsx";
import { MemoryVaultPage } from "./pages/MemoryVaultPage.tsx";
import { EvolutionPage } from "./pages/EvolutionPage.tsx";
import { SettingsPage } from "./pages/SettingsPage.tsx";
import { CommandPalette } from "./components/CommandPalette.tsx";
import { ProvenanceDrawer } from "./components/ProvenanceDrawer.tsx";

export const CONSOLE_TABS = [
  { id: "projects", label: "项目" },
  { id: "bots", label: "BOT 与职能" },
  { id: "memory", label: "记忆与知识" },
  { id: "evolution", label: "进化" },
  { id: "settings", label: "设置" },
] as const;

export type ConsoleTabId = (typeof CONSOLE_TABS)[number]["id"];

export function SuperfishBrandMark(props: { readonly size?: number }): ReactNode {
  const s = props.size ?? 18;
  return (
    <svg width={s} height={s} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M3.5 12C5.8 7.5 10.2 5.5 15 6.3C17.4 6.7 19.6 8.2 21 10.1L18.6 12L21 13.9C19.6 15.8 17.4 17.3 15 17.7C10.2 18.5 5.8 16.5 3.5 12Z"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
      <circle cx="9.2" cy="11.2" r="1.35" fill="currentColor" />
    </svg>
  );
}

export function SuperfishMainPanel(props: {
  readonly openSession?: (sessionId: string) => void;
} = {}): ReactNode {
  const [activeTab, setActiveTab] = useState<ConsoleTabId>("projects");
  const [themeMode, setThemeMode] = useState<ThemeMode>("auto");
  const [hostDark, setHostDark] = useState<boolean>(() => detectDshDarkMode());

  const [health, setHealth] = useState<HealthDto | null>(null);
  const [overview, setOverview] = useState<OverviewDto | null>(null);
  const [doctor, setDoctor] = useState<DoctorDto | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [verifyingChain, setVerifyingChain] = useState<boolean>(false);
  const [error, setError] = useState<{ readonly code: string; readonly message: string } | null>(null);
  const [searchOpen, setSearchOpen] = useState<boolean>(false);
  const [provenanceTarget, setProvenanceTarget] = useState<{ readonly kind: string; readonly id: string } | null>(null);

  // Global Cmd/Ctrl+K shortcut for instant federated search
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearchOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Sync live with DSH document.body[data-ds-dark-theme]
  useEffect(() => {
    if (typeof document === "undefined" || !document.body) return;
    const sync = (): void => setHostDark(detectDshDarkMode());
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(document.body, { attributes: true, attributeFilter: ["data-ds-dark-theme"] });
    return () => obs.disconnect();
  }, []);

  const refreshCore = useCallback(async () => {
    setLoading(true);
    setError(null);
    const [hRes, oRes, dRes] = await Promise.all([
      fetchSuperfish<HealthDto>("/health"),
      fetchSuperfish<OverviewDto>("/overview"),
      fetchSuperfish<DoctorDto>("/doctor?verifyChain=0"),
    ]);
    if (!hRes.ok) {
      setHealth(null);
      setOverview(null);
      setDoctor(null);
      setError({ code: hRes.code, message: hRes.message });
      setLoading(false);
      return;
    }
    setHealth(hRes.data);
    setOverview(oRes.ok ? oRes.data : null);
    setDoctor(dRes.ok ? dRes.data : null);
    setLoading(false);
  }, []);

  const runFullChainVerify = useCallback(async () => {
    setVerifyingChain(true);
    const res = await fetchSuperfish<DoctorDto>("/doctor?verifyChain=1");
    if (res.ok) setDoctor(res.data);
    else setError({ code: res.code, message: res.message });
    setVerifyingChain(false);
  }, []);

  useEffect(() => {
    void refreshCore();
  }, [refreshCore]);

  const palette = resolvePalette(themeMode, hostDark);
  const readyCount = overview?.counts.readyDecisions ?? 0;
  const allDbOk = Boolean(health?.ok);

  return (
    <div className="sf-root" style={tokensToCssVars(palette)}>
      <style>{SCOPED_PANEL_CSS}</style>

      <header className="sf-topbar">
        <div className="sf-brand">
          <span style={{ color: "var(--sf-accent)", display: "inline-flex" }}>
            <SuperfishBrandMark size={20} />
          </span>
          <span>SuperFish</span>
          <Badge tone="accent">v2.1</Badge>
        </div>

        <nav className="sf-tabs" role="tablist" aria-label="SuperFish 主导航">
          {CONSOLE_TABS.map((tab) => {
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={selected}
                className="sf-tab"
                onClick={() => setActiveTab(tab.id)}
              >
                <span>{tab.label}</span>
                {tab.id === "evolution" && readyCount > 0 && (
                  <Badge tone="warn">{readyCount}</Badge>
                )}
              </button>
            );
          })}
        </nav>

        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button
            type="button"
            className="sf-btn"
            onClick={() => setSearchOpen(true)}
            title="全局联合检索（Cmd/Ctrl + K）"
          >
            <span>检索</span>
            <span className="sf-mono" style={{ fontSize: 11, color: "var(--sf-ink-3)" }}>⌘K</span>
          </button>
          <button
            type="button"
            className="sf-btn"
            onClick={() => setActiveTab("settings")}
            title="查看三库健康与系统诊断"
          >
            <StatusDot tone={health === null ? "neutral" : allDbOk ? "ok" : "danger"} />
            <span>{health === null ? "检测中" : allDbOk ? "三库正常" : "需检查"}</span>
          </button>
          <button
            type="button"
            className="sf-btn"
            onClick={() => void refreshCore()}
            disabled={loading}
          >
            {loading ? "刷新中…" : "刷新"}
          </button>
        </div>
      </header>

      <main className="sf-main">
        <div className="sf-container">
          {error && (
            <ErrorBanner
              code={error.code}
              message={error.message}
              onRetry={() => void refreshCore()}
            />
          )}

          {activeTab === "projects" && (
            <ProjectsPage
              openSession={props.openSession}
              onOverviewChanged={() => void refreshCore()}
            />
          )}

          {activeTab === "bots" && (
            <BotsFunctionsPage onOverviewChanged={() => void refreshCore()} />
          )}

          {activeTab === "memory" && (
            <MemoryVaultPage
              onInspectProvenance={(kind, id) => setProvenanceTarget({ kind, id })}
              onOpenSearch={() => setSearchOpen(true)}
              onOverviewChanged={() => void refreshCore()}
            />
          )}

          {activeTab === "evolution" && (
            <EvolutionPage
              onInspectProvenance={(kind, id) => setProvenanceTarget({ kind, id })}
              onOverviewChanged={() => void refreshCore()}
            />
          )}

          {activeTab === "settings" && (
            <SettingsPage
              health={health}
              doctor={doctor}
              themeMode={themeMode}
              onThemeModeChange={setThemeMode}
              verifyingChain={verifyingChain}
              onVerifyChain={() => void runFullChainVerify()}
              onOverviewChanged={() => void refreshCore()}
            />
          )}
        </div>
      </main>

      <CommandPalette
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        onInspectProvenance={(kind, id) => setProvenanceTarget({ kind, id })}
      />
      <ProvenanceDrawer
        target={provenanceTarget}
        onNavigate={(kind, id) => setProvenanceTarget({ kind, id })}
        onClose={() => setProvenanceTarget(null)}
      />
    </div>
  );
}
