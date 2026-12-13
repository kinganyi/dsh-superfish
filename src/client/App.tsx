/**
 * SuperFish v2.3 Main Console Shell (5 Conventional Chinese Tabs).
 *
 * Tabs:
 *   1. 项目 (projects)
 *   2. BOT 与职能 (bots)
 *   3. 记忆与知识 (memory)
 *   4. 进化 (evolution)
 *   5. 设置 (settings — includes live System Health & Diagnostics)
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  type DoctorDto,
  type HealthDto,
  type OverviewDto,
  type SettingsOverviewDto,
} from "./api.ts";
import { SuperfishBrandMark } from "./components/Icons.tsx";
import {
  Badge,
  ErrorBanner,
  StatusDot,
} from "./components/Primitives.tsx";
import { isImeComposing } from "./utils/keyboard.ts";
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

export { SuperfishBrandMark };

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
  const [partialWarnings, setPartialWarnings] = useState<
    ReadonlyArray<{ readonly code: string; readonly text: string }>
  >([]);
  const [doctorError, setDoctorError] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState<boolean>(false);
  const [provenanceTarget, setProvenanceTarget] = useState<{ readonly kind: string; readonly id: string } | null>(null);
  const themeHydratedRef = useRef<boolean>(false);
  const refreshSeqRef = useRef<number>(0);
  const doctorSeqRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const openSearchPalette = useCallback((): void => {
    setProvenanceTarget(null);
    setSearchOpen(true);
  }, []);

  // Global Cmd/Ctrl+K shortcut for instant federated search
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (isImeComposing(e)) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearchOpen((prev) => {
          const next = !prev;
          if (next) setProvenanceTarget(null);
          return next;
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Sync live with DSH document.body[data-ds-dark-theme], documentElement[data-ds-theme-source,style], and OS matchMedia
  useEffect(() => {
    if (typeof document === "undefined") return;
    const sync = (): void => setHostDark(detectDshDarkMode());
    sync();

    const bodyObs = document.body ? new MutationObserver(sync) : null;
    if (bodyObs && document.body) {
      bodyObs.observe(document.body, { attributes: true, attributeFilter: ["data-ds-dark-theme"] });
    }

    const docObs = document.documentElement ? new MutationObserver(sync) : null;
    if (docObs && document.documentElement) {
      docObs.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-ds-theme-source", "style"],
      });
    }

    const mq =
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;
    if (mq) {
      if (typeof mq.addEventListener === "function") {
        mq.addEventListener("change", sync);
      } else if (typeof mq.addListener === "function") {
        mq.addListener(sync);
      }
    }

    return () => {
      bodyObs?.disconnect();
      docObs?.disconnect();
      if (mq) {
        if (typeof mq.removeEventListener === "function") {
          mq.removeEventListener("change", sync);
        } else if (typeof mq.removeListener === "function") {
          mq.removeListener(sync);
        }
      }
    };
  }, []);

  const refreshCore = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    const docSeq = ++doctorSeqRef.current;
    setLoading(true);
    setError(null);
    setPartialWarnings([]);
    setDoctorError(null);

    // Fire lightweight quick-doctor independently so slow diagnostics never block first paint.
    const doctorPromise = fetchSuperfish<DoctorDto>("/doctor?verifyChain=0&fast=1");

    const [hRes, oRes, sRes] = await Promise.all([
      fetchSuperfish<HealthDto>("/health"),
      fetchSuperfish<OverviewDto>("/overview"),
      !themeHydratedRef.current
        ? fetchSuperfish<SettingsOverviewDto>("/settings/overview")
        : Promise.resolve(null),
    ]);

    if (!mountedRef.current || refreshSeqRef.current !== seq) return;

    if (!hRes.ok) {
      setHealth(null);
      setOverview(null);
      setDoctor(null);
      setError({ code: hRes.code, message: hRes.message });
      setLoading(false);
      return;
    }

    const baseWarnings: Array<{ readonly code: string; readonly text: string }> = [];
    setHealth(hRes.data);

    if (oRes.ok) {
      setOverview(oRes.data);
    } else {
      baseWarnings.push({ code: oRes.code, text: `总览计数读取失败：${oRes.message}` });
    }

    if (sRes && sRes.ok) {
      themeHydratedRef.current = true;
      const persistedMode = sRes.data.prefs?.themeMode;
      if (persistedMode === "auto" || persistedMode === "light" || persistedMode === "dark") {
        setThemeMode(persistedMode);
      }
    }

    setPartialWarnings(baseWarnings);
    setLoading(false);

    void doctorPromise.then((dRes) => {
      if (!mountedRef.current || doctorSeqRef.current !== docSeq) return;
      if (dRes.ok) {
        setDoctor(dRes.data);
        setDoctorError(null);
      } else {
        setDoctor(null);
        setDoctorError(dRes.message);
        setPartialWarnings((prev) => [
          ...prev.filter((w) => !w.text.startsWith("系统体检读取失败：")),
          { code: dRes.code, text: `系统体检读取失败：${dRes.message}` },
        ]);
      }
    });
  }, []);

  const runFullChainVerify = useCallback(async () => {
    const docSeq = ++doctorSeqRef.current;
    setVerifyingChain(true);
    setDoctorError(null);
    try {
      const res = await fetchSuperfish<DoctorDto>("/doctor?verifyChain=1");
      if (!mountedRef.current || doctorSeqRef.current !== docSeq) return;
      if (res.ok) {
        setDoctor(res.data);
        setPartialWarnings((prev) => prev.filter((w) => !w.text.startsWith("系统体检读取失败：")));
      } else {
        setDoctorError(res.message);
        setError({ code: res.code, message: res.message });
      }
    } finally {
      if (mountedRef.current) setVerifyingChain(false);
    }
  }, []);

  useEffect(() => {
    void refreshCore();
  }, [refreshCore]);

  const palette = resolvePalette(themeMode, hostDark);
  const readyCount = overview?.counts.readyDecisions ?? 0;
  const allDbOk = Boolean(health?.ok);
  const editionBadge = overview?.schemaEdition ?? health?.edition ?? "v2.5";
  const hasOpenOverlay = searchOpen || provenanceTarget !== null;

  return (
    <div className="sf-root" style={tokensToCssVars(palette)}>
      <style>{SCOPED_PANEL_CSS}</style>

      <header className="sf-topbar">
        <div className="sf-brand">
          <span style={{ color: "var(--sf-accent)", display: "inline-flex" }}>
            <SuperfishBrandMark size={20} />
          </span>
          <span>SuperFish</span>
          <Badge tone="accent">{editionBadge}</Badge>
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
            onClick={openSearchPalette}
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

          {partialWarnings.length > 0 && !error && (
            <div
              role="alert"
              title={partialWarnings.map((w) => w.code).join(", ")}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                padding: "9px 13px",
                borderRadius: 9,
                background: "var(--sf-warn-soft)",
                border: "1px solid var(--sf-warn-border)",
                color: "var(--sf-warn)",
                fontSize: 12.5,
              }}
            >
              <span>部分运行指标读取未完成：{partialWarnings.map((w) => w.text).join("；")}</span>
              <button type="button" className="sf-btn" onClick={() => void refreshCore()}>
                重新读取
              </button>
            </div>
          )}

          {activeTab === "projects" && (
            <ProjectsPage
              openSession={props.openSession}
              onOverviewChanged={() => void refreshCore()}
            />
          )}

          {activeTab === "bots" && (
            <BotsFunctionsPage
              onInspectProvenance={(kind, id) => setProvenanceTarget({ kind, id })}
              onOverviewChanged={() => void refreshCore()}
            />
          )}

          {activeTab === "memory" && (
            <MemoryVaultPage
              onInspectProvenance={(kind, id) => setProvenanceTarget({ kind, id })}
              onOpenSearch={openSearchPalette}
              onOverviewChanged={() => void refreshCore()}
            />
          )}

          {activeTab === "evolution" && (
            <EvolutionPage
              hasOpenOverlay={hasOpenOverlay}
              onInspectProvenance={(kind, id) => setProvenanceTarget({ kind, id })}
              onOverviewChanged={() => void refreshCore()}
            />
          )}

          {activeTab === "settings" && (
            <SettingsPage
              health={health}
              doctor={doctor}
              doctorError={doctorError}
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
