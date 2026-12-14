/**
 * SuperFish v2.6 Main Console Shell — Mica + Liquid Glass + Electronic Precision.
 *
 * Visual base (v2 定稿):
 *  - Zero-re-render pointer refraction (`--sf-mx`, `--sf-my`) on `.sf-root` so Mica & Liquid
 *    Glass panes subtly catch ambient light as the pointer moves.
 *  - Dual-scale precision grid + ambient code/coordinate telemetry layer behind glass surfaces.
 *  - Slim 24px bottom electronic telemetry rail (`CTL` / `MEM` / `CRP` diodes + active zone code).
 *
 * v2.6 performance contract (never regress):
 *  - Module-level `lastActiveTab` memory + Keep-Alive for the 5 main tabs (`visitedTabs` +
 *    `display: activeTab === id ? "block" : "none"`), so re-entry is a 0 ms repaint and
 *    every page receives `isActive` to gate polling / hidden requests.
 *  - First-paint hydration straight from the shared SWR module cache (0 ms, zero flash);
 *    a cache-hydrated mount revalidates silently instead of flashing the busy state.
 *  - `refreshCore` only awaits the fast trio (`/health`, `/overview`, `/settings/overview`);
 *    `/doctor?verifyChain=0&fast=1` is fired in parallel and resolved asynchronously, so a
 *    slow diagnostics pass can never block first paint.
 *  - `refreshOverviewOnly()` is the silent post-write path used by child pages: counts
 *    update, but the top bar never grays out and health/doctor are not re-run.
 *  - `navigateToSettingsGroup("storage")` powers the one-click 「前往重绑目录」 jump from
 *    the knowledge base into `SettingsPage(requestedGroup)`.
 */
import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import {
  fetchSuperfish,
  type DoctorDto,
  type HealthDto,
  type OverviewDto,
  type SettingsOverviewDto,
} from "./api.ts";
import { SuperfishBrandMark } from "./components/Icons.tsx";
import { ErrorBanner, StatusDot } from "./components/Primitives.tsx";
import { peekSuperfishCache, uiMemory } from "./cache.ts";
import { isImeComposing } from "./utils/keyboard.ts";
import {
  detectDshDarkMode,
  resolvePalette,
  SCOPED_PANEL_CSS,
  tokensToCssVars,
  type ThemeMode,
  type ZoneId,
} from "./theme.ts";
import { ProjectsPage } from "./pages/ProjectsPage.tsx";
import { BotsFunctionsPage } from "./pages/BotsFunctionsPage.tsx";
import { MemoryVaultPage } from "./pages/MemoryVaultPage.tsx";
import { EvolutionPage } from "./pages/EvolutionPage.tsx";
import { SettingsPage, type SettingsGroupId } from "./pages/SettingsPage.tsx";
import { CommandPalette } from "./components/CommandPalette.tsx";
import { ProvenanceDrawer } from "./components/ProvenanceDrawer.tsx";

/** Canonical request paths — the SWR cache is keyed by the exact path string. */
const HEALTH_PATH = "/health";
const OVERVIEW_PATH = "/overview";
const QUICK_DOCTOR_PATH = "/doctor?verifyChain=0&fast=1";
const SETTINGS_OVERVIEW_PATH = "/settings/overview";

export const CONSOLE_TABS = [
  { id: "projects", label: "项目跟进", zone: "warroom" as ZoneId, primary: true },
  { id: "memory", label: "知识记忆", zone: "brain" as ZoneId, primary: true },
  { id: "bots", label: "BOT角色", zone: "beings" as ZoneId, primary: false },
  { id: "evolution", label: "进化", zone: "evolution" as ZoneId, primary: false },
  { id: "settings", label: "设置", zone: "system" as ZoneId, primary: false },
] as const;

export type ConsoleTabId = (typeof CONSOLE_TABS)[number]["id"];

export { SuperfishBrandMark };

export function SuperfishMainPanel(props: {
  readonly openSession?: (sessionId: string) => void;
} = {}): ReactNode {
  // Restore the last visited tab from the module-level UI memory so returning
  // from a DSH conversation lands exactly where the human left off.
  const [activeTab, setActiveTab] = useState<ConsoleTabId>(() => uiMemory.lastActiveTab);
  // Keep-Alive bookkeeping: once a tab has been visited it stays mounted and is
  // only toggled with `display`, so switching tabs is a 0ms repaint.
  const [visitedTabs, setVisitedTabs] = useState<ReadonlySet<ConsoleTabId>>(
    () => new Set<ConsoleTabId>([uiMemory.lastActiveTab]),
  );
  const [requestedSettingsGroup, setRequestedSettingsGroup] = useState<SettingsGroupId | null>(null);
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => {
    const persisted = peekSuperfishCache<SettingsOverviewDto>(SETTINGS_OVERVIEW_PATH)?.data.prefs
      ?.themeMode;
    return persisted === "auto" || persisted === "light" || persisted === "dark" ? persisted : "auto";
  });
  const [hostDark, setHostDark] = useState<boolean>(() => detectDshDarkMode());

  // First frame hydrates synchronously from the module cache (0ms, zero flash).
  const [health, setHealth] = useState<HealthDto | null>(
    () => peekSuperfishCache<HealthDto>(HEALTH_PATH)?.data ?? null,
  );
  const [overview, setOverview] = useState<OverviewDto | null>(
    () => peekSuperfishCache<OverviewDto>(OVERVIEW_PATH)?.data ?? null,
  );
  const [doctor, setDoctor] = useState<DoctorDto | null>(
    () => peekSuperfishCache<DoctorDto>(QUICK_DOCTOR_PATH)?.data ?? null,
  );
  const [loading, setLoading] = useState<boolean>(
    () => peekSuperfishCache<HealthDto>(HEALTH_PATH) === undefined,
  );
  const [verifyingChain, setVerifyingChain] = useState<boolean>(false);
  const [error, setError] = useState<{ readonly code: string; readonly message: string } | null>(null);
  const [partialWarnings, setPartialWarnings] = useState<
    ReadonlyArray<{ readonly code: string; readonly text: string }>
  >([]);
  const [doctorError, setDoctorError] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState<boolean>(false);
  const [provenanceTarget, setProvenanceTarget] = useState<{ readonly kind: string; readonly id: string } | null>(null);

  const themeHydratedRef = useRef<boolean>(
    peekSuperfishCache<SettingsOverviewDto>(SETTINGS_OVERVIEW_PATH) !== undefined,
  );
  const refreshSeqRef = useRef<number>(0);
  const doctorSeqRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);
  const hydratedAtMountRef = useRef<boolean>(
    peekSuperfishCache<HealthDto>(HEALTH_PATH) !== undefined,
  );
  const rootRef = useRef<HTMLDivElement | null>(null);
  const rafRef = useRef<number | null>(null);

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

  /**
   * Pointer refraction, written as CSS custom properties inside one rAF.
   * React never re-renders for a pointer move, so the Mica highlight costs no work
   * beyond a style write on the root element.
   */
  const handlePointerMove = useCallback((e: MouseEvent<HTMLDivElement>): void => {
    const el = rootRef.current;
    if (!el || rafRef.current !== null) return;
    const rect = el.getBoundingClientRect();
    const x = Math.round(e.clientX - rect.left);
    const y = Math.round(e.clientY - rect.top);
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      if (rootRef.current) {
        rootRef.current.style.setProperty("--sf-mx", `${x}px`);
        rootRef.current.style.setProperty("--sf-my", `${y}px`);
      }
    });
  }, []);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
    };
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

  /**
   * Silent refresh of `/overview` only.
   * Child pages call this after a write: counts update, but the top bar never
   * grays out and `/health` + `/doctor` are not re-run.
   */
  const refreshOverviewOnly = useCallback(async (): Promise<void> => {
    const res = await fetchSuperfish<OverviewDto>(OVERVIEW_PATH);
    if (!mountedRef.current) return;
    if (!res.ok) return; // the write that triggered this already reported its own result
    setOverview(res.data);
    setPartialWarnings((prev) => prev.filter((w) => !w.text.startsWith("总览计数读取失败：")));
  }, []);

  const refreshCore = useCallback(async (silent = false) => {
    const seq = ++refreshSeqRef.current;
    const docSeq = ++doctorSeqRef.current;
    if (!silent) setLoading(true);
    setError(null);
    setPartialWarnings([]);
    setDoctorError(null);

    // Fire lightweight quick-doctor independently so slow diagnostics never block first paint.
    const doctorPromise = fetchSuperfish<DoctorDto>(QUICK_DOCTOR_PATH);

    const [hRes, oRes, sRes] = await Promise.all([
      fetchSuperfish<HealthDto>(HEALTH_PATH),
      fetchSuperfish<OverviewDto>(OVERVIEW_PATH),
      !themeHydratedRef.current
        ? fetchSuperfish<SettingsOverviewDto>(SETTINGS_OVERVIEW_PATH)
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

  const activateTab = useCallback((id: ConsoleTabId): void => {
    uiMemory.lastActiveTab = id;
    setActiveTab(id);
    setVisitedTabs((prev) => (prev.has(id) ? prev : new Set<ConsoleTabId>([...prev, id])));
  }, []);

  /** One-click jump from the knowledge base into 「设置 → 存储与语料」. */
  const navigateToSettingsGroup = useCallback(
    (group: SettingsGroupId): void => {
      uiMemory.lastSettingsGroup = group;
      setRequestedSettingsGroup(group);
      activateTab("settings");
    },
    [activateTab],
  );

  useEffect(() => {
    // A cache-hydrated first paint revalidates silently instead of showing the
    // busy state, which is what removes the flash when returning from a chat.
    void refreshCore(hydratedAtMountRef.current);
  }, [refreshCore]);

  const palette = resolvePalette(themeMode, hostDark);
  const activeDef = CONSOLE_TABS.find((t) => t.id === activeTab) ?? CONSOLE_TABS[0];
  const zone: ZoneId = activeDef.zone;
  const zoneMeta = palette.zones[zone];
  const readyCount = overview?.counts.readyDecisions ?? 0;
  const allDbOk = Boolean(health?.ok);
  const edition = overview?.schemaEdition ?? health?.edition ?? "v2.6";
  const hasOpenOverlay = searchOpen || provenanceTarget !== null;

  const primaryTabs = CONSOLE_TABS.filter((t) => t.primary);
  const secondaryTabs = CONSOLE_TABS.filter((t) => !t.primary);

  return (
    <div
      ref={rootRef}
      className="sf-root"
      data-zone={zone}
      data-theme={palette.dark ? "dark" : "light"}
      style={tokensToCssVars(palette, zone)}
      onMouseMove={handlePointerMove}
    >
      <style>{SCOPED_PANEL_CSS}</style>

      {/* Ambient Precision Crosshair & Electronic Code Texture Layer */}
      <div className="sf-bg-telemetry" aria-hidden="true">
        <div className="sf-bg-crossgrid" />
        <div className="sf-bg-code-margin" style={{ top: 10, left: 6 }}>
          {"0x00  SF.OS//KERNEL\n0x18  MEM.GRAPH.DUAL\n0x30  SYNC::ACTIVE"}
        </div>
        <div className="sf-bg-code-margin" style={{ bottom: 8, right: 10, textAlign: "right" }}>
          {`ZONE::${zoneMeta.code}\nHASH.CHAIN::OK`}
        </div>
      </div>

      <header className="sf-topbar">
        <div className="sf-brand">
          <span className="sf-brand-mark">
            <SuperfishBrandMark size={15} />
          </span>
          <span className="sf-brand-name">SuperFish</span>
          <span className="sf-ver">{edition}</span>
        </div>

        <nav className="sf-nav" role="tablist" aria-label="SuperFish 主导航">
          {primaryTabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              className="sf-nav-item"
              onClick={() => activateTab(tab.id)}
            >
              <span className="sf-nav-led" aria-hidden="true" />
              <span>{tab.label}</span>
            </button>
          ))}
          <span className="sf-nav-sep" aria-hidden="true" />
          {secondaryTabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              className="sf-nav-item sf-nav-item--secondary"
              onClick={() => activateTab(tab.id)}
            >
              <span>{tab.label}</span>
              {tab.id === "evolution" && readyCount > 0 && (
                <span className="sf-nav-count">{readyCount}</span>
              )}
            </button>
          ))}
        </nav>

        <div className="sf-topbar-right">
          <button
            type="button"
            className="sf-btn sf-btn-sm"
            onClick={openSearchPalette}
            title="全局联合检索（Cmd/Ctrl + K）"
          >
            <span>检索</span>
            <span className="sf-mono" style={{ fontSize: 11, color: "var(--sf-ink-3)" }}>⌘K</span>
          </button>
          <button
            type="button"
            className="sf-btn sf-btn-ghost sf-btn-sm"
            onClick={() => activateTab("settings")}
            title={health === null ? "正在自检三库状态" : allDbOk ? "控制 / 记忆 / 语料三库健康" : "检测到异常，点击进入系统健康"}
          >
            <StatusDot tone={health === null ? "neutral" : allDbOk ? "ok" : "danger"} />
            <span className="sf-mono" style={{ fontSize: 11 }}>
              {health === null ? "SYS" : allDbOk ? "三库正常" : "需检查"}
            </span>
          </button>
          <button
            type="button"
            className="sf-btn sf-btn-ghost sf-btn-sm"
            onClick={() => setThemeMode((m) => (m === "dark" ? "light" : m === "light" ? "auto" : "dark"))}
            title={`主题切换：当前${themeMode === "auto" ? "跟随宿主" : themeMode === "dark" ? "深色" : "浅色"}`}
          >
            {themeMode === "dark" ? "深色" : themeMode === "light" ? "浅色" : "自动"}
          </button>
          <button
            type="button"
            className="sf-btn sf-btn-ghost sf-btn-sm"
            onClick={() => void refreshCore()}
            disabled={loading}
            title="重新读取运行指标与三库体检"
          >
            {loading ? "刷新中…" : "刷新"}
          </button>
        </div>
      </header>

      <main className="sf-main">
        {error && (
          <div style={{ padding: "8px 14px 0" }}>
            <ErrorBanner code={error.code} message={error.message} onRetry={() => void refreshCore()} />
          </div>
        )}

        {!error && partialWarnings.length > 0 && (
          <div style={{ padding: "8px 14px 0" }}>
            <div
              role="alert"
              title={partialWarnings.map((w) => w.code).join(", ")}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 10,
                padding: "6px 12px",
                borderRadius: 3,
                background: "var(--sf-warn-soft)",
                border: "1px solid var(--sf-warn-border)",
                color: "var(--sf-warn)",
                fontSize: 12,
              }}
            >
              <span>部分运行指标读取未完成：{partialWarnings.map((w) => w.text).join("；")}</span>
              <button type="button" className="sf-btn sf-btn-sm" onClick={() => void refreshCore()}>
                重新读取
              </button>
            </div>
          </div>
        )}

        {/* Keep-Alive: a visited tab stays mounted and is toggled by `display`,
            so re-entry is instant (state, scroll, selected rows and drafts all
            survive) while `isActive` gates polling and hidden requests. */}
        {visitedTabs.has("projects") && (
          <div style={{ display: activeTab === "projects" ? "block" : "none" }}>
            <ProjectsPage
              isActive={activeTab === "projects"}
              openSession={props.openSession}
              onOverviewChanged={() => void refreshOverviewOnly()}
            />
          </div>
        )}

        {visitedTabs.has("memory") && (
          <div style={{ display: activeTab === "memory" ? "block" : "none" }}>
            <MemoryVaultPage
              isActive={activeTab === "memory"}
              onInspectProvenance={(kind, id) => setProvenanceTarget({ kind, id })}
              onOpenSearch={openSearchPalette}
              onNavigateTab={(tab) => activateTab(tab)}
              onGoToStorageSettings={() => navigateToSettingsGroup("storage")}
              onOverviewChanged={() => void refreshOverviewOnly()}
            />
          </div>
        )}

        {visitedTabs.has("bots") && (
          <div style={{ display: activeTab === "bots" ? "block" : "none" }}>
            <BotsFunctionsPage
              isActive={activeTab === "bots"}
              onInspectProvenance={(kind, id) => setProvenanceTarget({ kind, id })}
              onOverviewChanged={() => void refreshOverviewOnly()}
            />
          </div>
        )}

        {visitedTabs.has("evolution") && (
          <div style={{ display: activeTab === "evolution" ? "block" : "none" }}>
            <EvolutionPage
              isActive={activeTab === "evolution"}
              hasOpenOverlay={hasOpenOverlay}
              onInspectProvenance={(kind, id) => setProvenanceTarget({ kind, id })}
              onOverviewChanged={() => void refreshOverviewOnly()}
            />
          </div>
        )}

        {visitedTabs.has("settings") && (
          <div style={{ display: activeTab === "settings" ? "block" : "none" }}>
            <SettingsPage
              isActive={activeTab === "settings"}
              requestedGroup={requestedSettingsGroup}
              onRequestedGroupHandled={() => setRequestedSettingsGroup(null)}
              health={health}
              doctor={doctor}
              doctorError={doctorError}
              themeMode={themeMode}
              onThemeModeChange={setThemeMode}
              verifyingChain={verifyingChain}
              onVerifyChain={() => void runFullChainVerify()}
              onOverviewChanged={() => void refreshOverviewOnly()}
            />
          </div>
        )}
      </main>

      {/* Bottom Electronic Telemetry Status Rail */}
      <footer className="sf-statusbar">
        <div className="sf-statusbar-group">
          <span style={{ color: "var(--sf-zone-accent)", fontWeight: 700 }}>{`ZONE::${zoneMeta.code}`}</span>
          <span className="sf-db-pill">
            <StatusDot tone={health?.databases.control.ok ? "ok" : "neutral"} />
            CTL
          </span>
          <span className="sf-db-pill">
            <StatusDot tone={health?.databases.memory.ok ? "ok" : "neutral"} />
            MEM
          </span>
          <span className="sf-db-pill">
            <StatusDot tone={health?.databases.corpus.ok ? "ok" : "neutral"} />
            CRP
          </span>
          {overview && (
            <span>
              {`PRJ:${overview.counts.projects} · MEM:${overview.counts.memories} · DOC:${overview.counts.vaultDocs} · BOT:${overview.counts.bots}`}
            </span>
          )}
        </div>
        <div className="sf-statusbar-group">
          <span>⌘K 联合检索</span>
          <span>·</span>
          <span>ESC 关闭弹窗</span>
        </div>
      </footer>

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
