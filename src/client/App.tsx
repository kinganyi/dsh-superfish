import { CONSOLE_TABS, type ConsoleTabId } from "./navigation.ts";
import { Home } from "./companion/Home.tsx";
import { Feedback, FeedbackLayer, WorkspaceView } from "./components/Feedback.tsx";
import { installTextareaAutoGrow } from "./utils/autoGrowTextarea.ts";
import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import {
  fetchSuperfish,
  type DoctorDto,
  type HealthDto,
  type OverviewDto,
  type SettingsOverviewDto,
} from "./api.ts";
import { Glyph, SuperfishBrandMark } from "./components/Icons.tsx";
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
import { isWhaleBlankClick, useDualPixelWhale } from "./components/AmbientWhale.tsx";

/** Canonical request paths — the SWR cache is keyed by the exact path string. */
const HEALTH_PATH = "/health";
const OVERVIEW_PATH = "/overview";
const QUICK_DOCTOR_PATH = "/doctor?verifyChain=0&fast=1";
const SETTINGS_OVERVIEW_PATH = "/settings/overview";

export { CONSOLE_TABS, type ConsoleTabId } from "./navigation.ts";
export { SuperfishBrandMark };

export function SuperfishMainPanel(props: {
  readonly openSession?: (sessionId: string) => void;
} = {}): ReactNode {
  // Restore the last visited tab from the module-level UI memory so returning
  // from a DSH conversation lands exactly where the human left off.
  const [quick, setQuick] = useState(false);
  const [requestedProject, setRequestedProject] = useState<string | null>(null);
  const [compact, setCompact] = useState(uiMemory.compact);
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
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (rootRef.current) return installTextareaAutoGrow(rootRef.current);
  }, []);

  // DSH may resize the center panel independently of the browser viewport.
  useEffect(() => {
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) root.style.setProperty("--sf-height", entry.contentRect.height + "px");
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, []);

  const openSearchPalette = useCallback((): void => {
    setProvenanceTarget(null);
    setSearchOpen(true);
  }, []);

  // Global Cmd/Ctrl+K shortcut for instant federated search
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (isImeComposing(e) || !rootRef.current?.getClientRects().length) return;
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
    setQuick(false);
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
  const readyCount = overview?.counts.readyDecisions ?? 0;
  // 顶栏「进化」：主数字看累计已处理（审批通过/拒绝均 +1），待办提醒看全部未决提案；
  // 旧字段 readyDecisions / brewingDecisions 仅作兼容降级，不改变其它页面语义。
  const pendingCount = overview?.counts.pendingDecisions ?? readyCount;
  const processedCount = overview?.counts.processedDecisions ?? 0;
  const adoptedCount = overview?.counts.adoptedDecisions ?? 0;
  const rejectedCount = overview?.counts.rejectedDecisions ?? 0;
  const brewingCount = overview?.counts.brewingDecisions ?? Math.max(0, pendingCount - readyCount);
  const otherPendingCount = Math.max(0, pendingCount - readyCount - brewingCount);
  const decisionSummary = `累计已处理 ${processedCount}（已采纳 ${adoptedCount} · 反例 ${rejectedCount}）· 待办 ${pendingCount}（可立即拍板 ${readyCount} · 排队/暂缓 ${brewingCount}${otherPendingCount > 0 ? ` · 其他未归类 ${otherPendingCount}` : ""}）`;
  const hasOpenOverlay = searchOpen || provenanceTarget !== null;

  // The ambient whale is one engine driving two surfaces: the deep backdrop behind the glass,
  // and the near-top foreground layer above the page content but under every overlay.
  const whale = useDualPixelWhale(palette.dark);

  // Zone switches repaint the telemetry veins; the whale ink follows that same palette change.
  useEffect((): void => whale.redraw(), [whale.redraw, zone]);

  // One quiet breach just after the console appears, then stillness until a blank click.
  useEffect(() => {
    if (uiMemory.lastActiveTab === "home") return;
    const id = window.setTimeout(() => whale.play(), 350);
    return () => window.clearTimeout(id);
  }, [whale.play]);

  // Clicking blank console space breaches again; a click while playing is dropped, so the
  // dots ↔ code alternation stays legible instead of restarting on every stray click.
  const handleBlankClick = useCallback(
    (event: MouseEvent<HTMLDivElement>): void => {
      if (uiMemory.lastActiveTab !== "home" && !quick && isWhaleBlankClick(event)) whale.play();
    },
    [whale.play, quick],
  );

  return (
    <div
      ref={rootRef}
      className="sf-root"
      data-zone={zone}
      data-home={activeTab === "home"}
      data-compact={compact}
      data-theme={palette.dark ? "dark" : "light"}
      style={tokensToCssVars(palette, zone)}
      onClick={handleBlankClick}
    >
      <style>{SCOPED_PANEL_CSS}</style>


      <div className="sf-backdrop" aria-hidden="true">
        <canvas ref={whale.backgroundRef} className="sf-whale-canvas sf-whale-canvas--bg" data-sf-whale-layer="background" />
      </div>
      <header className="sf-mast">
        <div className="sf-inner">
          <button className="sf-brand" type="button" aria-label="SuperFish · 鲸跃" title="鲸跃" onClick={() => whale.play()}>
            <SuperfishBrandMark size={32} /><span>SuperFish</span>
          </button>
          <nav className="sf-global" aria-label="SuperFish 主导航" onKeyDown={e=>{
            if (isImeComposing(e) || !["ArrowLeft","ArrowRight","Home","End"].includes(e.key)) return;
            const routes = Array.from(e.currentTarget.querySelectorAll("button"));
            const from = routes.indexOf(e.target as HTMLButtonElement);
            const step = e.key==="ArrowLeft" ? -1 : 1;
            const index = e.key==="Home" ? 0 : e.key==="End" ? routes.length-1 : (from+step+routes.length)%routes.length;
            e.preventDefault();
            routes[index]?.focus();
          }}>
            {CONSOLE_TABS.map(({ id, label }) => {
              const isEvolution = id === "evolution";
              return (
                <button key={id} type="button" className="sf-route" aria-current={activeTab === id ? "page" : undefined}
                  title={isEvolution ? decisionSummary : undefined}
                  aria-label={isEvolution ? `进化 · ${decisionSummary}` : undefined}
                  onClick={() => activateTab(id)}>
                  <Glyph name={id} size={17} />{label}
                  {isEvolution && processedCount > 0 && (
                    <b title={`累计已处理 ${processedCount}（已采纳 ${adoptedCount} · 反例 ${rejectedCount}）`}>
                      {processedCount > 9999 ? "9999+" : processedCount}
                    </b>
                  )}
                  {isEvolution && pendingCount > 0 && (
                    <>
                      <span className="sf-route-todo-dot" aria-hidden="true" />
                      <span className="sf-route-todo-label" aria-hidden="true">待办 {pendingCount}</span>
                    </>
                  )}
                </button>
              );
            })}
          </nav>
          <button className="sf-finder" type="button" onClick={openSearchPalette} aria-label="联合检索" aria-keyshortcuts="Control+k Meta+k">
            <Glyph name="search" /><span>联合检索</span><kbd>Ctrl K</kbd>
          </button>
          <button type="button" className="sf-density" aria-label="紧凑模式" aria-pressed={compact}
            title={compact?"展开插画页头":"紧凑模式 · 收起插画页头"}
            onClick={()=>{uiMemory.compact=!compact;setCompact(!compact);}}>
            <Glyph name={compact?"expand":"compact"} size={17}/>
          </button>
        </div>
      </header>

      <FeedbackLayer>
      <main className="sf-main">
        {error && <ErrorBanner {...error} onRetry={() => void refreshCore()} />}
        {!error && partialWarnings.length > 0 && (
          <Feedback tone="warn" heading="部分运行指标读取未完成" code={partialWarnings.map(w => w.code).join(", ")}
            message={partialWarnings.map(w => w.text).join("；")}>
            <button type="button" className="sf-btn sf-btn-sm" onClick={() => void refreshCore()}>
              重新读取
            </button>
          </Feedback>
        )}

        {/* Keep-Alive: a visited tab stays mounted and is toggled by `display`,
            so re-entry is instant (state, scroll, selected rows and drafts all
            survive) while `isActive` gates polling and hidden requests. */}
        <Home active={activeTab === "home"} quick={quick} onClose={() => setQuick(false)}
          onTheme={setThemeMode} onNavigate={(tab, key) => {
            if (tab === "projects" && key) setRequestedProject(key);
            activateTab(tab);
          }} onSource={(kind,id) => { setQuick(false); setProvenanceTarget({kind,id}); }} />

        {visitedTabs.has("projects") && (
          <WorkspaceView active={activeTab === "projects"}>
            <ProjectsPage
              requestedKey={requestedProject} onKeyHandled={() => setRequestedProject(null)}
              isActive={activeTab === "projects"}
              openSession={props.openSession}
              onOverviewChanged={() => void refreshOverviewOnly()}
            />
          </WorkspaceView>
        )}

        {visitedTabs.has("memory") && (
          <WorkspaceView active={activeTab === "memory"}>
            <MemoryVaultPage
              isActive={activeTab === "memory"}
              onInspectProvenance={(kind, id) => setProvenanceTarget({ kind, id })}
              onOpenSearch={openSearchPalette}
              onNavigateTab={(tab) => activateTab(tab)}
              onGoToStorageSettings={() => navigateToSettingsGroup("storage")}
              onOverviewChanged={() => void refreshOverviewOnly()}
            />
          </WorkspaceView>
        )}

        {visitedTabs.has("bots") && (
          <WorkspaceView active={activeTab === "bots"}>
            <BotsFunctionsPage
              openSession={props.openSession}
              isActive={activeTab === "bots"}
              onInspectProvenance={(kind, id) => setProvenanceTarget({ kind, id })}
              onOverviewChanged={() => void refreshOverviewOnly()}
            />
          </WorkspaceView>
        )}

        {visitedTabs.has("evolution") && (
          <WorkspaceView active={activeTab === "evolution"}>
            <EvolutionPage
              isActive={activeTab === "evolution"}
              hasOpenOverlay={hasOpenOverlay}
              onInspectProvenance={(kind, id) => setProvenanceTarget({ kind, id })}
              onOverviewChanged={() => void refreshOverviewOnly()}
            />
          </WorkspaceView>
        )}

        {visitedTabs.has("settings") && (
          <WorkspaceView active={activeTab === "settings"}>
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
          </WorkspaceView>
        )}

        {/* Foreground surface of the dual whale. Last child of `.sf-main`, above the page
            content, below `.sf-statusbar` (15) and every overlay (120 / 900); pointer-events are
            off, so it is purely optical. */}
        <div className="sf-ambient-foreground" aria-hidden="true">
          <canvas
            ref={whale.foregroundRef}
            className="sf-whale-canvas sf-whale-canvas--fg"
            data-sf-whale-layer="foreground"
            aria-hidden="true"
          />
        </div>
      </main>
      </FeedbackLayer>

      <footer className="sf-statusbar">
        <div className="sf-inner">
          <button className="sf-health" type="button" title="查看控制库、记忆库和语料库健康状态"
            onClick={() => navigateToSettingsGroup("health")}>
            {(["control", "memory", "corpus"] as const).map((key, i) => (
              <span key={key}>
                <StatusDot tone={health ? (health.databases[key].ok ? "ok" : "danger") : "neutral"} />
                {["控制库","记忆库","语料库"][i]}
              </span>
            ))}
          </button>
          {overview && <span className="sf-totals">项目 {overview.counts.projects}　记忆 {overview.counts.memories}　文档 {overview.counts.vaultDocs}　BOT {overview.counts.bots}</span>}
          {activeTab !== "home" && <button type="button" className="sf-quick-call" onClick={() => setQuick(true)}><Glyph name="chat" size={14}/>与 SuperFish 对话</button>}
          <span className="sf-hints">{loading ? "同步中…" : "Ctrl K  联合检索　 ·　 Esc  关闭弹窗"}</span>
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
