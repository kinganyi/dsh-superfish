/**
 * `<ProjectResultsPage>` 样板 1 成果台（言纹 · 第 3 集交付）。
 * - 全页唯一头部（`<h1>` 项目标题 +「需要你处理 N」+ 最近移除入口 + 成果货架/成果区分段切换 + 审美基调切换），
 *   无第二行大标题、无「管理」页签；
 * - 严格三段顺序：项目目标 -> 工作线与关键成果货架 -> 需要你处理；
 * - 会话行内嵌在工作线卡内：角色、设备·Agent 标签、最后活跃时间、当前在做；点会话名出现「打开对话」；
 *   「归属」按钮 2 步改到另一工作线（`POST /sessions/assign-stream` 成功后仅迁移工作线，标题与角色不变）；
 * - 「需要你处理」验收或退回后即时减少；移除 KR 先乐观移除、失败回滚并提示，最近移除抽屉可一键恢复。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement } from "react";
import { SfSurfaceScope } from "../../platform/surface-scope.tsx";
import { useSuperfishNavigator } from "../../platform/navigator.ts";
import { AssetDirectoryView } from "../../delivery/AssetDirectoryView.tsx";
import { DeliveryCard } from "../../delivery/DeliveryCard.tsx";
import { createDeliveryApi } from "../../delivery/api.ts";
import { ensureDeliveryStyles, presetStyle } from "../../delivery/styles.ts";
import {
  DEFAULT_SAMPLE1_API_BASE,
  DEFAULT_SAMPLE1_PROJECT_KEY,
  type DeliveryDensity,
  type DeliveryReceipt,
  type DeliveryThemeMode,
  type HostContextLike,
  type KrCard,
  type ProjectOverview,
  type SessionRef,
  type SidebarRightLike,
  type VisualPresetKey,
  type WorkStream,
} from "../../delivery/types.ts";
import { initialPendingIds, moveSessionToStream, resolveShelfItems } from "../../delivery-logic/state.ts";

export interface ProjectResultsPageProps {
  readonly projectKey?: string;
  readonly initialDensity?: DeliveryDensity;
  readonly density?: DeliveryDensity;
  readonly apiBase?: string;
  readonly initialData?: ProjectOverview;
  readonly themeMode?: DeliveryThemeMode;
  readonly visualPreset?: VisualPresetKey;
  readonly ctx?: unknown;
  readonly sidebarRight?: SidebarRightLike | null;
  readonly onOpenSession?: (sessionId: string) => void;
  readonly openSession?: (sessionId: string) => void;
}

function tryGetService(ctx: HostContextLike | undefined, name: string): unknown {
  if (!ctx || typeof ctx.get !== "function") return undefined;
  try {
    return ctx.get(name);
  } catch {
    return undefined;
  }
}

export function ProjectResultsPage(props: ProjectResultsPageProps): ReactElement {
  const projectKey = props.projectKey ?? DEFAULT_SAMPLE1_PROJECT_KEY;
  const apiBase = props.apiBase ?? DEFAULT_SAMPLE1_API_BASE;
  const api = useMemo(() => createDeliveryApi(apiBase), [apiBase]);
  const navigator = useSuperfishNavigator();

  const seed = props.initialData ?? null;
  const [overview, setOverview] = useState<ProjectOverview | null>(seed);
  const [krs, setKrs] = useState<KrCard[]>(() => (seed ? resolveShelfItems(seed) : []));
  const [pendingIds, setPendingIds] = useState<string[]>(() => (seed ? initialPendingIds(seed) : []));
  const [streams, setStreams] = useState<WorkStream[]>(() => seed?.streams ?? []);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pageNotice, setPageNotice] = useState<string | null>(null);

  const [viewMode, setViewMode] = useState<"shelf" | "assets">("shelf");
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [assignMenuFor, setAssignMenuFor] = useState<string | null>(null);
  const [openedSessionText, setOpenedSessionText] = useState<string | null>(null);

  const [highlightPending, setHighlightPending] = useState(false);
  const [removedDelta, setRemovedDelta] = useState(0);
  const [removedItems, setRemovedItems] = useState<KrCard[]>([]);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [receipts, setReceipts] = useState<Record<string, DeliveryReceipt>>({});

  // 审美预设：默认丙（跟随宿主，themeMode='auto'）
  const [presetKey, setPresetKey] = useState<VisualPresetKey>(props.visualPreset ?? "host");
  const [hostThemeMode, setHostThemeMode] = useState<DeliveryThemeMode>(props.themeMode ?? "auto");
  const effectiveThemeMode: DeliveryThemeMode =
    presetKey === "cinema" ? "dark" : presetKey === "paper" ? "light" : hostThemeMode;

  // 窄容器（如 380px 右栏）自动紧凑
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [narrowContainer, setNarrowContainer] = useState(false);
  const requestedDensity: DeliveryDensity = props.density ?? props.initialDensity ?? "full";
  const effectiveDensity: DeliveryDensity = requestedDensity === "compact" || narrowContainer ? "compact" : "full";

  const pendingSectionRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    ensureDeliveryStyles();
  }, []);

  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return undefined;
    const obs = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0;
      if (w > 0) setNarrowContainer(w <= 460);
    });
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  // 首屏拉取真实 overview（initialData 仅作首帧种子与断网兜底）
  useEffect(() => {
    let cancelled = false;
    api.getProjectOverview(projectKey)
      .then((data) => {
        if (cancelled) return;
        setOverview(data);
        setKrs(resolveShelfItems(data));
        setPendingIds(initialPendingIds(data));
        setStreams(data.streams ?? []);
        setLoadError(null);
      })
      .catch((err) => {
        if (cancelled) return;
        if (!seed) {
          setLoadError(err instanceof Error ? err.message : "项目成果总览加载失败");
        }
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅 projectKey / apiBase 变化重拉
  }, [projectKey, apiBase]);

  const pendingItems = useMemo(
    () =>
      pendingIds
        .map((id) => krs.find((k) => k.krId === id))
        .filter((k): k is KrCard => Boolean(k) && k!.status === "pending_acceptance"),
    [pendingIds, krs],
  );
  const pendingCount = pendingItems.length;
  const baseRemovedCount = overview?.removedCount ?? 0;
  const removedCount = Math.max(0, baseRemovedCount + removedDelta);

  const handleJumpToPending = (): void => {
    setHighlightPending(true);
    const el = pendingSectionRef.current;
    if (el && typeof el.scrollIntoView === "function") {
      try {
        el.scrollIntoView({ behavior: "smooth", block: "start" });
      } catch {
        // jsdom 等环境不支持平滑滚动时忽略
      }
    }
  };

  const handleKrChanged = useCallback((updated: KrCard): void => {
    setKrs((prev) => {
      const exists = prev.some((k) => k.krId === updated.krId);
      return exists ? prev.map((k) => (k.krId === updated.krId ? updated : k)) : [...prev, updated];
    });
    if (updated.status !== "pending_acceptance") {
      setPendingIds((prev) => prev.filter((id) => id !== updated.krId));
    }
  }, []);

  const handleRequestRemove = async (target: KrCard): Promise<void> => {
    // 先同步乐观移除（不等接口返回）
    const snapshotKrs = krs;
    const snapshotPendingIds = pendingIds;
    setKrs((prev) => prev.filter((k) => k.krId !== target.krId));
    setPendingIds((prev) => prev.filter((id) => id !== target.krId));
    setRemovedItems((prev) => [target, ...prev.filter((k) => k.krId !== target.krId)]);
    setRemovedDelta((d) => d + 1);
    setRemoveError(null);
    try {
      await api.removeKr(target.krId);
    } catch (err) {
      // 失败完整回滚并明确提示
      setKrs(snapshotKrs);
      setPendingIds(snapshotPendingIds);
      setRemovedItems((prev) => prev.filter((k) => k.krId !== target.krId));
      setRemovedDelta((d) => d - 1);
      setRemoveError(`移除失败，已恢复原卡片「${target.title}」：${err instanceof Error ? err.message : "网络异常"}`);
    }
  };

  const toggleDrawer = async (): Promise<void> => {
    const next = !drawerOpen;
    setDrawerOpen(next);
    if (!next) return;
    try {
      const res = await api.getRecentlyRemoved(projectKey);
      setRemovedItems((prev) => {
        const map = new Map<string, KrCard>();
        for (const k of prev) map.set(k.krId, k);
        for (const k of res.items ?? []) {
          if (!map.has(k.krId)) map.set(k.krId, k);
        }
        return [...map.values()];
      });
    } catch {
      // 接口不可达时仍展示本地乐观移除记录
    }
  };

  const handleRestore = async (krId: string): Promise<void> => {
    setRemoveError(null);
    try {
      const res = await api.restoreKr(krId);
      const restored: KrCard = res.kr;
      if (restored) {
        const normalized: KrCard = restored.status === "removed" ? { ...restored, status: "pending_acceptance" } : restored;
        setKrs((prev) => (prev.some((k) => k.krId === normalized.krId) ? prev.map((k) => (k.krId === normalized.krId ? normalized : k)) : [...prev, normalized]));
        if (normalized.status === "pending_acceptance") {
          setPendingIds((prev) => (prev.includes(normalized.krId) ? prev : [...prev, normalized.krId]));
        }
      }
      setRemovedItems((prev) => prev.filter((k) => k.krId !== krId));
      setRemovedDelta((d) => d - 1);
    } catch (err) {
      setRemoveError(err instanceof Error ? err.message : "恢复失败，请重试");
    }
  };

  const handleAssignStream = async (session: SessionRef, targetStreamId: string): Promise<void> => {
    setAssignMenuFor(null);
    setPageNotice(null);
    try {
      await api.assignStream({ sessionUid: session.sessionUid, targetStreamId });
      const res = moveSessionToStream(streams, session.sessionUid, targetStreamId);
      if (res.moved) {
        setStreams(res.streams);
        const targetName = streams.find((s) => s.streamId === targetStreamId)?.name ?? "";
        setPageNotice(`已将「${session.title}」归入「${targetName}」，会话标题与角色保持不变`);
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "调整会话归属失败");
    }
  };

  const openSessionById = (sessionId: string): void => {
    const fallbackSession = streams.flatMap((s) => s.sessions).find((s) => s.sessionUid === sessionId);
    setOpenedSessionText(fallbackSession ? `正在打开对话：${fallbackSession.title}` : "正在打开对话");
    if (props.onOpenSession) {
      props.onOpenSession(sessionId);
      return;
    }
    if (props.openSession) {
      props.openSession(sessionId);
      return;
    }
    const ctx = props.ctx as HostContextLike | undefined;
    const uiWs =
      (ctx?.uiWorkspace as { openSession?: (id: string) => void } | undefined)
      ?? (tryGetService(ctx, "uiWorkspace") as { openSession?: (id: string) => void } | undefined);
    if (uiWs && typeof uiWs.openSession === "function") {
      try {
        uiWs.openSession(sessionId);
        return;
      } catch {
        // 降级到领域导航事件
      }
    }
    navigator.navigate({ type: "session", sessionId });
  };

  const renderCard = (kr: KrCard, highlight = false): ReactElement => (
    <DeliveryCard
      key={kr.krId}
      kr={kr}
      density={effectiveDensity}
      apiBase={apiBase}
      projectKey={projectKey}
      themeMode={effectiveThemeMode}
      visualPreset={presetKey}
      highlight={highlight}
      {...(props.ctx !== undefined ? { ctx: props.ctx } : {})}
      {...(props.sidebarRight !== undefined ? { sidebarRight: props.sidebarRight } : {})}
      onKrChanged={handleKrChanged}
      onRequestRemove={handleRequestRemove}
      deliveryReceipt={receipts[kr.krId] ?? null}
      onDeliveryReceipt={(krId, r) => {
        setReceipts((prev) => {
          if (!r) {
            if (!(krId in prev)) return prev;
            const next = { ...prev };
            delete next[krId];
            return next;
          }
          return { ...prev, [krId]: r };
        });
      }}
    />
  );

  const segmentedBtnStyle = (active: boolean): CSSProperties => ({
    borderBottom: active ? "2px solid var(--dl-accent)" : "2px solid transparent",
    fontWeight: active ? 650 : 500,
    borderRadius: "6px 6px 0 0",
    background: active ? "var(--dl-accent-soft)" : "transparent",
    borderTopColor: "transparent",
    borderLeftColor: "transparent",
    borderRightColor: "transparent",
  });

  return (
    <SfSurfaceScope
      density={effectiveDensity}
      zone="projects"
      surface={effectiveDensity === "compact" ? "card" : "panel"}
      themeMode={effectiveThemeMode}
    >
      <div
        ref={rootRef}
        className="sf-dl-root sf-project-results"
        data-testid="project-results-page"
        data-density={effectiveDensity}
        data-theme-mode={effectiveThemeMode}
        data-visual-preset={presetKey}
        style={{
          ...presetStyle(presetKey, effectiveThemeMode),
          padding: effectiveDensity === "compact" ? 10 : 20,
          display: "flex",
          flexDirection: "column",
          gap: effectiveDensity === "compact" ? 12 : 18,
          minWidth: 0,
        }}
      >
        {/* 全页唯一头部 */}
        <header
          data-testid="results-page-header"
          className="sf-dl-panel"
          style={{ padding: effectiveDensity === "compact" ? "10px 12px" : "16px 18px", display: "flex", flexDirection: "column", gap: 10 }}
        >
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
            <h1 style={{ margin: 0, fontSize: effectiveDensity === "compact" ? 18 : 23, fontWeight: 750, letterSpacing: "-0.01em", color: "var(--dl-ink)" }}>
              {overview?.title ?? "言纹 · 第 3 集交付"}
            </h1>
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
              <button
                type="button"
                className="sf-dl-btn sf-dl-btn-primary"
                data-testid="header-pending-btn"
                onClick={handleJumpToPending}
              >
                需要你处理 {pendingCount}
              </button>
              <button
                type="button"
                className="sf-dl-btn"
                data-testid="recently-removed-btn"
                aria-expanded={drawerOpen}
                title="最近移除（可恢复）"
                onClick={() => void toggleDrawer()}
              >
                最近移除 <span className="sf-dl-badge" data-testid="removed-count-badge">{removedCount}</span>
              </button>
            </div>
          </div>

          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <div role="tablist" aria-label="成果台视图切换" style={{ display: "flex", gap: 4 }}>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "shelf"}
                className="sf-dl-btn sf-dl-btn-sm"
                style={segmentedBtnStyle(viewMode === "shelf")}
                onClick={() => setViewMode("shelf")}
              >
                成果货架
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "assets"}
                className="sf-dl-btn sf-dl-btn-sm"
                style={segmentedBtnStyle(viewMode === "assets")}
                onClick={() => setViewMode("assets")}
              >
                成果区
              </button>
            </div>

            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 4 }}>
              <span className="sf-dl-muted" style={{ fontSize: 11.5 }}>基调：</span>
              <button
                type="button"
                className={presetKey === "cinema" ? "sf-dl-btn sf-dl-btn-sm sf-dl-btn-primary" : "sf-dl-btn sf-dl-btn-sm"}
                aria-pressed={presetKey === "cinema"}
                onClick={() => {
                  setPresetKey("cinema");
                  setHostThemeMode("dark");
                }}
              >
                影院深审片台
              </button>
              <button
                type="button"
                className={presetKey === "paper" ? "sf-dl-btn sf-dl-btn-sm sf-dl-btn-primary" : "sf-dl-btn sf-dl-btn-sm"}
                aria-pressed={presetKey === "paper"}
                onClick={() => {
                  setPresetKey("paper");
                  setHostThemeMode("light");
                }}
              >
                纸质浅工作台
              </button>
              <button
                type="button"
                className={presetKey === "host" ? "sf-dl-btn sf-dl-btn-sm sf-dl-btn-primary" : "sf-dl-btn sf-dl-btn-sm"}
                aria-pressed={presetKey === "host"}
                onClick={() => {
                  setPresetKey("host");
                  setHostThemeMode(props.themeMode ?? "auto");
                }}
              >
                跟随宿主
              </button>
            </div>
          </div>
        </header>

        {loadError ? <div className="sf-dl-notice-err" role="alert">{loadError}</div> : null}
        {pageNotice ? <div className="sf-dl-notice-ok" data-testid="page-notice">{pageNotice}</div> : null}
        {removeError ? <div className="sf-dl-notice-err" data-testid="remove-error-banner" role="alert">{removeError}</div> : null}
        {openedSessionText ? <div className="sf-dl-muted" data-testid="open-session-notice">{openedSessionText}</div> : null}

        {/* 最近移除（可恢复）抽屉 */}
        {drawerOpen ? (
          <aside className="sf-dl-panel" data-testid="recently-removed-drawer" aria-label="最近移除" style={{ padding: 12, display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong style={{ fontSize: 13.5 }}>最近移除（可恢复）</strong>
              <button type="button" className="sf-dl-btn sf-dl-btn-sm" onClick={() => setDrawerOpen(false)}>收起抽屉</button>
            </div>
            {removedItems.length === 0 ? (
              <div className="sf-dl-muted">抽屉里暂无可恢复的条目。</div>
            ) : (
              removedItems.map((item) => (
                <div key={item.krId} className="sf-dl-subpanel" data-testid={`removed-item-${item.krId}`} style={{ padding: "8px 10px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <div>
                    <div style={{ fontSize: 13, fontWeight: 600 }}>{item.title}</div>
                    <div className="sf-dl-muted">原工作线：{item.streamName} · 不会出现在默认货架</div>
                  </div>
                  <button
                    type="button"
                    className="sf-dl-btn sf-dl-btn-sm sf-dl-btn-primary"
                    data-testid={`restore-kr-${item.krId}`}
                    onClick={() => void handleRestore(item.krId)}
                  >
                    恢复
                  </button>
                </div>
              ))
            )}
          </aside>
        ) : null}

        {viewMode === "shelf" ? (
          <>
            {/* 1. 项目目标 */}
            <section
              className="sf-dl-panel"
              data-testid="section-goal"
              style={{ padding: effectiveDensity === "compact" ? "10px 12px" : "14px 16px", display: "flex", flexDirection: "column", gap: 8 }}
            >
              <h2 style={{ margin: 0, fontSize: 14, fontWeight: 650, color: "var(--dl-ink-2)" }}>项目目标</h2>
              <div style={{ fontSize: effectiveDensity === "compact" ? 14 : 16, fontWeight: 650, lineHeight: 1.5, color: "var(--dl-ink)" }} data-testid="goal-text">
                {overview?.goalText ?? "做出一部让观众追下去的东方奇幻短剧"}
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
                <strong data-testid="goal-progress-text" style={{ fontSize: 13.5, color: "var(--dl-ink)" }}>
                  {overview?.progressText ?? "4 / 11 项关键成果已验收（36%）"}
                </strong>
                <span style={{ fontSize: 12, color: "var(--dl-ink-3)" }} data-testid="goal-progress-hint">
                  {overview?.progressHint ?? "项目不以 100% 为必须终点"}
                </span>
              </div>
            </section>

            {/* 2. 工作线与关键成果货架 */}
            <section data-testid="section-streams" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 8, padding: "0 2px" }}>
                <h2 style={{ margin: 0, fontSize: 15, fontWeight: 700, color: "var(--dl-ink)" }}>工作线与关键成果货架</h2>
                <span className="sf-dl-muted">会话嵌在所属工作线内，可直接调整归属</span>
              </div>

              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: effectiveDensity === "compact" ? "minmax(0, 1fr)" : "repeat(auto-fit, minmax(290px, 1fr))",
                  gap: 12,
                }}
              >
                {streams.map((stream) => {
                  const streamKrs = krs.filter((k) => k.streamId === stream.streamId);
                  return (
                    <div
                      key={stream.streamId}
                      className="sf-dl-panel"
                      data-testid={`stream-card-${stream.streamId}`}
                      style={{ padding: 12, display: "flex", flexDirection: "column", gap: 9 }}
                    >
                      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                        <strong style={{ fontSize: 14, color: "var(--dl-ink)" }}>{stream.name}</strong>
                        <span className="sf-dl-badge">进度 {stream.progressText}</span>
                      </div>
                      <div className="sf-dl-muted" style={{ fontSize: 12 }}>
                        负责人：{stream.leadName} · 会话 {stream.sessions.length} 个 · 线内成果 {streamKrs.length} 项
                      </div>

                      <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
                        {stream.sessions.map((s) => {
                          const selected = selectedSessionId === s.sessionUid;
                          const menuOpen = assignMenuFor === s.sessionUid;
                          return (
                            <div
                              key={s.sessionUid}
                              className="sf-dl-subpanel"
                              data-testid={`session-row-${s.sessionUid}`}
                              data-stream-id={stream.streamId}
                              style={{ padding: "8px 9px", display: "flex", flexDirection: "column", gap: 5, border: selected ? "1px solid var(--dl-accent)" : undefined }}
                            >
                              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                                <button
                                  type="button"
                                  data-testid={`session-title-${s.sessionUid}`}
                                  style={{
                                    border: "none",
                                    background: "transparent",
                                    padding: 0,
                                    margin: 0,
                                    fontSize: 13,
                                    fontWeight: 650,
                                    color: "var(--dl-accent)",
                                    cursor: "pointer",
                                    textAlign: "left",
                                  }}
                                  onClick={() => setSelectedSessionId((prev) => (prev === s.sessionUid ? null : s.sessionUid))}
                                >
                                  {s.title}
                                </button>
                                <div style={{ display: "inline-flex", gap: 5, alignItems: "center" }}>
                                  {selected ? (
                                    <button
                                      type="button"
                                      className="sf-dl-btn sf-dl-btn-sm sf-dl-btn-primary"
                                      data-testid={`open-session-${s.sessionUid}`}
                                      onClick={() => openSessionById(s.sessionUid)}
                                    >
                                      打开对话
                                    </button>
                                  ) : null}
                                  <button
                                    type="button"
                                    className="sf-dl-btn sf-dl-btn-sm"
                                    data-testid={`assign-btn-${s.sessionUid}`}
                                    aria-expanded={menuOpen}
                                    onClick={() => setAssignMenuFor((prev) => (prev === s.sessionUid ? null : s.sessionUid))}
                                  >
                                    归属
                                  </button>
                                </div>
                              </div>
                              <div style={{ fontSize: 11.5, color: "var(--dl-ink-2)" }}>
                                <span data-testid={`session-role-${s.sessionUid}`}>{s.roleLabel}</span>
                                <span> · {s.deviceAgentLabel}</span>
                              </div>
                              <div className="sf-dl-muted" style={{ fontSize: 11.5 }}>
                                最后活跃：{s.lastActiveText} · 当前在做：{s.doingText}
                              </div>

                              {menuOpen ? (
                                <div
                                  className="sf-dl-panel"
                                  data-testid={`assign-menu-${s.sessionUid}`}
                                  style={{ padding: 6, display: "flex", flexDirection: "column", gap: 4, marginTop: 2 }}
                                >
                                  <div className="sf-dl-muted" style={{ fontSize: 11 }}>选择要归入的工作线：</div>
                                  {streams
                                    .filter((st) => st.streamId !== stream.streamId)
                                    .map((st) => (
                                      <button
                                        key={st.streamId}
                                        type="button"
                                        className="sf-dl-btn sf-dl-btn-sm"
                                        data-testid={`assign-target-${s.sessionUid}-${st.streamId}`}
                                        style={{ justifyContent: "flex-start" }}
                                        onClick={() => void handleAssignStream(s, st.streamId)}
                                      >
                                        {st.name}
                                      </button>
                                    ))}
                                </div>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* 关键成果货架 */}
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div className="sf-dl-muted" style={{ fontSize: 12.5, fontWeight: 600 }}>关键成果货架（全部在架成果）</div>
                <div
                  data-testid="shelf-card-grid"
                  style={{
                    display: "grid",
                    gridTemplateColumns: effectiveDensity === "compact" ? "minmax(0, 1fr)" : "repeat(auto-fill, minmax(360px, 1fr))",
                    gap: 12,
                  }}
                >
                  {krs.map((kr) => (
                    <div key={`shelf-wrap-${kr.krId}`}>{renderCard(kr)}</div>
                  ))}
                </div>
              </div>
            </section>

            {/* 3. 需要你处理 */}
            <section
              ref={pendingSectionRef}
              data-testid="section-pending"
              style={{ display: "flex", flexDirection: "column", gap: 10 }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "0 2px" }}>
                <h2 style={{ margin: 0, fontSize: 15, fontWeight: 700, color: "var(--dl-ink)" }}>需要你处理</h2>
                <span className="sf-dl-badge" data-tone="warn" data-testid="pending-queue-count">{pendingCount}</span>
              </div>
              {pendingItems.length === 0 ? (
                <div className="sf-dl-panel sf-dl-muted" style={{ padding: 18, textAlign: "center" }} data-testid="pending-empty">
                  当前没有等你验收的成果。
                </div>
              ) : (
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: effectiveDensity === "compact" ? "minmax(0, 1fr)" : "repeat(auto-fill, minmax(360px, 1fr))",
                    gap: 12,
                  }}
                >
                  {pendingItems.map((kr, idx) => (
                    <div key={`pending-wrap-${kr.krId}`}>
                      {renderCard(kr, highlightPending && idx === 0)}
                    </div>
                  ))}
                </div>
              )}
            </section>
          </>
        ) : (
          <section className="sf-dl-panel" data-testid="section-assets" style={{ padding: effectiveDensity === "compact" ? 10 : 14 }}>
            <AssetDirectoryView
              projectKey={projectKey}
              apiBase={apiBase}
              compact={effectiveDensity === "compact"}
              active={viewMode === "assets"}
            />
          </section>
        )}
      </div>
    </SfSurfaceScope>
  );
}

export default ProjectResultsPage;
