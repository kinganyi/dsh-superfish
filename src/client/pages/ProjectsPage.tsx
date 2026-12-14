/**
 * 项目跟进 —— 单页、零模式切换的光学液态玻璃指挥甲板。
 *
 * 严格回应安逸的每一条产品与美学要求：
 *  1. 不做模式切换，所有核心关切同屏呈现，管理类重动作收于右侧滑出玻璃抽屉（零功能丢失）。
 *  2. 项目目标（而非项目名称）作为第一视觉主角；项目名称退居顶部紧凑切换器。
 *  3. 分支工作线排在关键成果之上，直接展示后端权威四段分色进度轨 + 挂载多会话芯片；
 *     点击工作线即可就地展开各会话的时间线任务树摘要（done/active/blocked/pending 真实标题）。
 *  4. 待处理事项（升级提问必答 + 总目标草案待审 + 写面重叠/风险巡检）与项目推进小组全部首屏可达，
 *     可直接就地答复提问、审批总目标提案、在推进小组定向 @ 发言唤醒原生会话。
 *  5. v2.6.0 性能增量（在本文件内原样保留）：`isActive` 门控 4s 串行轮询，隐藏标签页零请求；
 *     花名册快照即主讨论组日志，不再重复 `GET /rooms/:id/messages`；`/bots/brief` 复用 60s SWR
 *     缓存条目；`uiMemory.lastProjectKey` 记住上次选中的项目。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  type BotBriefDto,
  type FetchResult,
  type ProjectDetailDto,
  type ProjectMembershipDto,
  type ProjectPatrolReportDto,
  type ProjectRosterDto,
  type ProjectSummaryDto,
  type RoomMessageDto,
  type SessionDto,
  type StreamDto,
} from "../api.ts";
import {
  Badge,
  CoordTag,
  ElectronicTrack4,
  ErrorBanner,
  NoticeBanner,
  StatusDot,
} from "../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../components/SfSelect.tsx";
import { peekSuperfishCache, uiMemory } from "../cache.ts";
import { usePolling } from "../hooks/usePolling.ts";
import { GoalProposalBanner } from "./projects/GoalProposalBanner.tsx";
import { ProjectManageDrawer, type ManageDrawerTab } from "./projects/ProjectManageDrawer.tsx";
import { QuestionTicketCard } from "./projects/QuestionTicketCard.tsx";
import { SteeringConsole } from "./projects/SteeringConsole.tsx";

const STATUS_ZH: Readonly<Record<string, { readonly label: string; readonly tone: "ok" | "warn" | "neutral" }>> = {
  active: { label: "推进中", tone: "ok" },
  paused: { label: "已暂停", tone: "warn" },
  archived: { label: "已归档", tone: "neutral" },
};

const KR_TONE: Readonly<Record<string, { readonly label: string; readonly tone: "ok" | "accent" | "warn" | "neutral" }>> = {
  achieved: { label: "已达成", tone: "ok" },
  in_progress: { label: "进行中", tone: "accent" },
  at_risk: { label: "有风险", tone: "warn" },
  pending: { label: "未开始", tone: "neutral" },
};

function shortProjectCoord(projectId: string): string {
  const m = /(\d+)$/.exec(projectId);
  return `PRJ·${m ? m[1].padStart(2, "0") : projectId.slice(-2).toUpperCase()}`;
}

function extractGoalHeadline(markdown: string | null | undefined, fallback: string): string {
  if (!markdown) return fallback;
  for (const raw of markdown.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(">") || line.startsWith("-") || /^\d+\./.test(line)) {
      continue;
    }
    return line;
  }
  return fallback;
}

/** `/bots/brief` changes rarely: reuse the SWR copy for a minute across writes. */
const BOTS_BRIEF_STALE_MS = 60_000;

export function ProjectsPage(props: {
  /** Keep-Alive gate: while the tab is hidden no polling / hidden refresh runs. */
  readonly isActive?: boolean;
  readonly openSession?: (sessionId: string) => void;
  readonly onOverviewChanged?: () => void;
}): ReactNode {
  const [projects, setProjects] = useState<readonly ProjectSummaryDto[]>([]);
  const [bots, setBots] = useState<readonly BotBriefDto[]>([]);
  const [unassigned, setUnassigned] = useState<readonly SessionDto[]>([]);
  /** Restored from module-level UI memory so a panel remount lands on the same project. */
  const [selectedKey, setSelectedKey] = useState<string>(() => uiMemory.lastProjectKey);
  const [detail, setDetail] = useState<ProjectDetailDto | null>(null);
  const [roster, setRoster] = useState<ProjectRosterDto | null>(null);
  const [patrol, setPatrol] = useState<ProjectPatrolReportDto | null>(null);
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(null);
  const [messages, setMessages] = useState<readonly RoomMessageDto[]>([]);

  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<{ readonly code: string; readonly message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Expanded stream lane for inspecting multi-session timeline task trees
  const [expandedStreamId, setExpandedStreamId] = useState<string | null>(null);
  // Collapsible KR list under streams (expanded when <= 4)
  const [krExpanded, setKrExpanded] = useState<boolean>(true);
  // Active inline attention item id (null = compact 1-line summary rows so streams stay above the fold)
  const [expandedAttentionId, setExpandedAttentionId] = useState<string | null>(null);
  // Unified Glass Drawer for all management / creation / editing actions
  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);
  const [drawerTab, setDrawerTab] = useState<ManageDrawerTab>("goal");

  /**
   * Room id whose message log is already on screen (freshly fetched or mirrored
   * straight from `roster.steeringMessages`). The roster snapshot IS this room's
   * log, so the `selectedRoomId` effect must never fire a 100%-duplicate
   * `GET /rooms/:id/messages` right after the roster handed us the same list.
   */
  const roomMessagesRoomIdRef = useRef<string | null>(null);
  /** Monotonic guards: a slow response can never overwrite a newer selection. */
  const detailSeqRef = useRef<number>(0);
  const rosterSeqRef = useRef<number>(0);
  const roomSeqRef = useRef<number>(0);

  const openDrawer = useCallback((tab: ManageDrawerTab): void => {
    setDrawerTab(tab);
    setDrawerOpen(true);
  }, []);

  /**
   * `/bots/brief` is a near-static roster summary that every write used to
   * re-request. Serve it from the 60s SWR entry and only hit the host when stale
   * (any `/bots` write invalidates the entry, so renames still show up instantly).
   */
  const loadBotBrief = useCallback(async (): Promise<FetchResult<readonly BotBriefDto[]>> => {
    const cached = peekSuperfishCache<readonly BotBriefDto[]>("/bots/brief");
    if (cached && Date.now() - cached.fetchedAt < BOTS_BRIEF_STALE_MS) {
      return { ok: true, data: cached.data, durationMs: cached.durationMs, ts: cached.ts };
    }
    return fetchSuperfish<readonly BotBriefDto[]>("/bots/brief");
  }, []);

  const loadList = useCallback(async (silent = false): Promise<void> => {
    if (!silent) setLoading(true);
    const [pRes, bRes, sRes] = await Promise.all([
      fetchSuperfish<readonly ProjectSummaryDto[]>("/projects"),
      loadBotBrief(),
      fetchSuperfish<readonly SessionDto[]>("/sessions?unassigned=1"),
    ]);
    if (!pRes.ok) {
      if (!silent) {
        setError({ code: pRes.code, message: pRes.message });
        setLoading(false);
      }
      return;
    }
    setProjects(pRes.data);
    if (bRes.ok) setBots(bRes.data);
    if (sRes.ok) setUnassigned(sRes.data);
    if (!silent) setLoading(false);
    setSelectedKey((prev) => {
      if (prev && pRes.data.some((x) => x.key === prev)) return prev;
      return pRes.data.find((x) => x.status === "active")?.key ?? pRes.data[0]?.key ?? "";
    });
  }, [loadBotBrief]);

  const loadRoster = useCallback(async (key: string, silent = false): Promise<ProjectRosterDto | null> => {
    const seq = ++rosterSeqRef.current;
    if (!key) {
      setRoster(null);
      return null;
    }
    const res = await fetchSuperfish<ProjectRosterDto>(`/projects/${encodeURIComponent(key)}/roster`);
    if (seq !== rosterSeqRef.current) return null;
    if (!res.ok) {
      if (!silent) {
        setError({ code: res.code, message: `岗位花名册加载失败：${res.message}` });
      }
      return null;
    }
    setRoster(res.data);
    return res.data;
  }, []);

  const loadRoomMessages = useCallback(async (roomId: string, silent = false): Promise<void> => {
    const seq = ++roomSeqRef.current;
    if (!roomId) {
      setMessages([]);
      roomMessagesRoomIdRef.current = null;
      return;
    }
    const res = await fetchSuperfish<readonly RoomMessageDto[]>(`/rooms/${encodeURIComponent(roomId)}/messages`);
    if (seq !== roomSeqRef.current) return;
    if (!res.ok) {
      if (!silent) {
        setError({ code: res.code, message: `讨论组消息加载失败：${res.message}` });
      }
      return;
    }
    setMessages(res.data);
    roomMessagesRoomIdRef.current = roomId;
  }, []);

  const loadDetail = useCallback(async (key: string): Promise<void> => {
    const seq = ++detailSeqRef.current;
    if (!key) {
      setDetail(null);
      setRoster(null);
      setPatrol(null);
      setSelectedRoomId(null);
      setMessages([]);
      roomMessagesRoomIdRef.current = null;
      return;
    }
    const [dRes, rosterData, pRes] = await Promise.all([
      fetchSuperfish<ProjectDetailDto>(`/projects/${encodeURIComponent(key)}`),
      loadRoster(key, true),
      fetchSuperfish<ProjectPatrolReportDto>(`/projects/${encodeURIComponent(key)}/patrol`),
    ]);
    if (seq !== detailSeqRef.current) return;
    if (!dRes.ok) {
      setError({ code: dRes.code, message: dRes.message });
      return;
    }
    setError(null);
    setDetail(dRes.data);
    if (pRes.ok) setPatrol(pRes.data);

    const steeringRoomId = dRes.data.steeringRoom?.roomId ?? null;
    const defaultRoom = steeringRoomId ?? dRes.data.rooms[0]?.roomId ?? null;
    const currentRoomId = roomMessagesRoomIdRef.current;
    const nextRoomId =
      currentRoomId && dRes.data.rooms.some((r) => r.roomId === currentRoomId) ? currentRoomId : defaultRoom;
    setSelectedRoomId(nextRoomId);
    if (!nextRoomId) {
      setMessages([]);
      roomMessagesRoomIdRef.current = null;
      return;
    }
    // The roster snapshot already carries the steering room's message log: mirror
    // it instead of firing a duplicate `GET /rooms/:id/messages`.
    if (rosterData && steeringRoomId && nextRoomId === steeringRoomId) {
      setMessages(rosterData.steeringMessages);
      roomMessagesRoomIdRef.current = nextRoomId;
      return;
    }
    // Claim the slot before the await so the `selectedRoomId` effect can never
    // launch a second fetch for the very room already in flight.
    roomMessagesRoomIdRef.current = nextRoomId;
    await loadRoomMessages(nextRoomId);
  }, [loadRoster, loadRoomMessages]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    setExpandedStreamId(null);
    setExpandedAttentionId(null);
    setSelectedRoomId(null);
    setMessages([]);
    setRoster(null);
    roomMessagesRoomIdRef.current = null;
    void loadDetail(selectedKey);
    // A blank key is a legitimate state (no project yet); `loadDetail("")` clears detail.
  }, [selectedKey, loadDetail]);

  useEffect(() => {
    if (!selectedRoomId) {
      setMessages([]);
      roomMessagesRoomIdRef.current = null;
      return;
    }
    // Already showing this room's log (mirrored from the roster or just fetched):
    // skip the redundant request, but refresh the next time the human switches back.
    if (roomMessagesRoomIdRef.current === selectedRoomId) return;
    void loadRoomMessages(selectedRoomId);
  }, [selectedRoomId, loadRoomMessages]);

  // Gentle serialized 4-second polling, gated by the keep-alive `isActive` flag so a
  // hidden tab issues zero requests. The roster snapshot doubles as the live log of
  // the steering room, so a steering-room viewer never fires `GET /rooms/:id/messages`.
  usePolling(
    async () => {
      if (!selectedKey) return;
      const data = await loadRoster(selectedKey, true);
      if (!data) return;
      const mainRoomId = data.steeringRoom?.roomId ?? null;
      if (mainRoomId && selectedRoomId === mainRoomId) {
        setMessages(data.steeringMessages);
        roomMessagesRoomIdRef.current = mainRoomId;
      } else if (selectedRoomId) {
        await loadRoomMessages(selectedRoomId, true);
      }
    },
    { enabled: props.isActive !== false && Boolean(selectedKey), intervalMs: 4000 },
  );

  // Coming back to a kept-alive tab: refresh silently (no loading flags, no flash).
  const wasActiveRef = useRef<boolean>(props.isActive !== false);
  useEffect(() => {
    const active = props.isActive !== false;
    const resumed = active && !wasActiveRef.current;
    wasActiveRef.current = active;
    if (!resumed) return;
    void loadList(true);
    if (selectedKey) void loadDetail(selectedKey);
  }, [props.isActive, selectedKey, loadList, loadDetail]);

  // Remember the human's project so the next panel mount lands here directly.
  useEffect(() => {
    if (selectedKey) uiMemory.lastProjectKey = selectedKey;
  }, [selectedKey]);

  const refreshAll = useCallback(async (): Promise<void> => {
    await loadList();
    if (selectedKey) await loadDetail(selectedKey);
    props.onOverviewChanged?.();
  }, [loadList, loadDetail, selectedKey, props.onOverviewChanged]);

  const projectOptions: SfSelectOption[] = useMemo(
    () =>
      projects.map((p) => ({
        value: p.key,
        label: p.name,
        hint: `${STATUS_ZH[p.status]?.label ?? p.status} · ${p.streamCount}线`,
      })),
    [projects],
  );

  const project = detail?.project ?? null;
  const memberships: readonly ProjectMembershipDto[] = roster?.memberships ?? detail?.memberships ?? [];
  const goalProposals = roster?.goalProposals ?? detail?.goalProposals ?? [];
  const pendingGoalProposals = goalProposals.filter((g) => g.status === "proposed");
  const openTickets = (detail?.questionTickets ?? []).filter(
    (t) => t.status === "awaiting_human" || t.status === "escalated_to_pm" || t.status === "routed_to_leader",
  );
  const scopeOverlaps = detail?.scopeOverlaps ?? [];
  const patrolAlerts = (patrol?.streams ?? []).filter((s) => Boolean(s.alert));
  const attentionTotal =
    openTickets.length + pendingGoalProposals.length + scopeOverlaps.length + patrolAlerts.length;

  const activeStreams = (detail?.streams ?? []).filter((s) => s.status === "active");
  const overallProgress = project?.progress;
  const overallPct =
    overallProgress && overallProgress.fraction !== null ? Math.round(overallProgress.fraction * 100) : null;
  const activePresenceCount = (detail?.presence ?? []).filter((x) => x.status === "active").length;
  const goalText = extractGoalHeadline(
    detail?.goalDoc?.content,
    project?.progress.label ?? "尚未设定项目总目标，点击右侧「目标文档」起草。",
  );

  return (
    <div className="sf-proj-shell">
      {error && <ErrorBanner code={error.code} message={error.message} onRetry={() => void refreshAll()} />}
      {notice && <NoticeBanner message={notice} onDismiss={() => setNotice(null)} />}

      {/* ═══ Top Optical Goal & Telemetry Strip (Goal is Hero; Name is compact switcher) ═══ */}
      <section className="sf-glass sf-optic-stage sf-proj-hero">
        <div className="sf-proj-hero-top">
          {project ? (
            <>
              <CoordTag tone="accent">{shortProjectCoord(project.projectId)}</CoordTag>
              <SfSelect
                ariaLabel="切换项目"
                value={project.key}
                options={projectOptions}
                onChange={setSelectedKey}
                style={{ minWidth: 168 }}
              />
              <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11.5, color: "var(--sf-ink-2)" }}>
                <StatusDot tone={STATUS_ZH[project.status]?.tone ?? "neutral"} />
                {STATUS_ZH[project.status]?.label ?? project.status}
              </span>
            </>
          ) : (
            <span style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>{loading ? "正在加载项目…" : "暂无项目"}</span>
          )}

          {/* Quick-access management pill buttons (every v1 capability 1 click away) */}
          <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
            <button type="button" className="sf-btn sf-btn-sm" onClick={() => openDrawer("goal")}>
              目标文档
            </button>
            <button type="button" className="sf-btn sf-btn-sm" onClick={() => openDrawer("roster")}>
              花名册({memberships.filter((m) => m.status === "active").length})
            </button>
            <button type="button" className="sf-btn sf-btn-sm" onClick={() => openDrawer("sessions")}>
              会话归属{unassigned.length > 0 ? ` · ${unassigned.length}待领` : ""}
            </button>
            <button type="button" className="sf-btn sf-btn-sm" onClick={() => openDrawer("settings")}>
              设置
            </button>
            <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" onClick={() => openDrawer("create")}>
              + 新建项目
            </button>
          </div>
        </div>

        {project && (
          <>
            <div className="sf-proj-goal-row">
              <h1 className="sf-proj-goal-text" title="项目总目标（点击右侧「目标文档」编辑）">
                {goalText}
              </h1>
              <span
                className="sf-mono"
                style={{
                  fontSize: 19,
                  fontWeight: 700,
                  color: "var(--sf-zone-accent)",
                  flexShrink: 0,
                  letterSpacing: "-0.02em",
                }}
              >
                {overallPct === null ? "—" : `${overallPct}%`}
              </span>
            </div>

            <ElectronicTrack4
              done={overallProgress?.doneLeaves ?? 0}
              active={overallProgress?.activeLeaves ?? 0}
              blocked={overallProgress?.blockedLeaves ?? 0}
              total={overallProgress?.totalLeaves ?? 0}
              height={5}
              label="项目整体进度"
            />

            <div className="sf-proj-telemetry">
              <span><b>{activeStreams.length}</b>条分支线在跑</span>
              <span><b>{detail?.sessions.length ?? 0}</b>个关联会话</span>
              <span><b>{activePresenceCount}</b>BOT 在场</span>
              <span style={(overallProgress?.blockedLeaves ?? 0) > 0 ? { color: "var(--sf-warn)" } : undefined}>
                <b>{overallProgress?.blockedLeaves ?? 0}</b>项阻塞
              </span>
              <span style={attentionTotal > 0 ? { color: "var(--sf-danger)" } : undefined}>
                <b>{attentionTotal}</b>项待你处理
              </span>
              <div style={{ marginLeft: "auto", width: 92 }}>
                <div className="sf-signal-beam" data-active={activePresenceCount > 0 ? "true" : "false"} />
              </div>
            </div>
          </>
        )}
      </section>

      {/* ═══ Main Asymmetric Split: Left (Attention + Stream Lanes + KRs) | Right (Steering Console) ═══ */}
      {project && detail && (
        <div className="sf-proj-body">
          {/* LEFT: Actionable Attention + Multi-Session Branch Streams + Key Results */}
          <div className="sf-proj-left sf-pane-scroll">
            {/* 1. Attention Required (Compact 1-line kinetic rows by default so Branch Streams stay above the fold) */}
            {attentionTotal > 0 && (
              <section className="sf-glass" style={{ overflow: "hidden" }}>
                <div className="sf-tech-head">
                  <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                    <StatusDot tone="danger" />
                    <span className="sf-tech-code">// 01</span>
                    <strong style={{ fontSize: 12.5, fontWeight: 700 }}>需要你处理</strong>
                    <CoordTag tone="accent">{`${attentionTotal} 项`}</CoordTag>
                  </div>
                  {expandedAttentionId && (
                    <button
                      type="button"
                      className="sf-btn sf-btn-ghost sf-btn-sm"
                      onClick={() => setExpandedAttentionId(null)}
                    >
                      全部收起
                    </button>
                  )}
                </div>

                <div style={{ padding: "8px 11px", display: "flex", flexDirection: "column", gap: 5 }}>
                  {pendingGoalProposals.map((gp) => {
                    const key = `gp:${gp.proposalId}`;
                    const open = expandedAttentionId === key;
                    return (
                      <div key={gp.proposalId} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                        <div className="sf-alert-strip" data-tone="warn" style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                            <Badge tone="warn">总目标草案</Badge>
                            <span style={{ fontSize: 12, fontWeight: 600, color: "var(--sf-ink)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {gp.title}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="sf-btn sf-btn-sm"
                            onClick={() => setExpandedAttentionId(open ? null : key)}
                          >
                            {open ? "收起" : "审阅提案"}
                          </button>
                        </div>
                        {open && (
                          <GoalProposalBanner
                            projectKey={project.key}
                            proposals={[gp]}
                            currentGoalContent={detail.goalDoc?.content}
                            onChanged={async () => {
                              setExpandedAttentionId(null);
                              await refreshAll();
                            }}
                            onError={setError}
                            onNotice={setNotice}
                          />
                        )}
                      </div>
                    );
                  })}

                  {openTickets.map((ticket) => {
                    const key = `tk:${ticket.ticketId}`;
                    const open = expandedAttentionId === key;
                    const headline = ticket.questions[0]?.question ?? "等待你拍板的升级提问";
                    return (
                      <div key={ticket.ticketId} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                        <div className="sf-alert-strip" data-tone="danger" style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                            <Badge tone="danger">必答</Badge>
                            <span style={{ fontSize: 12, fontWeight: 600, color: "var(--sf-ink)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {headline}
                            </span>
                          </div>
                          <button
                            type="button"
                            className={`sf-btn sf-btn-sm ${open ? "" : "sf-btn-primary"}`}
                            onClick={() => setExpandedAttentionId(open ? null : key)}
                          >
                            {open ? "收起" : "立即答复"}
                          </button>
                        </div>
                        {open && (
                          <QuestionTicketCard
                            ticket={ticket}
                            onAnswered={async () => {
                              setExpandedAttentionId(null);
                              await refreshAll();
                            }}
                            onError={setError}
                          />
                        )}
                      </div>
                    );
                  })}

                  {scopeOverlaps.map((ov, idx) => (
                    <div
                      key={`ov-${ov.sessionA}-${ov.sessionB}-${idx}`}
                      className="sf-alert-strip"
                      data-tone="danger"
                      style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                        <Badge tone="danger">写面冲突</Badge>
                        <span style={{ fontSize: 12, fontWeight: 500, color: "var(--sf-ink)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {ov.reason}
                        </span>
                      </div>
                      <CoordTag>{`${ov.scopeA} × ${ov.scopeB}`}</CoordTag>
                    </div>
                  ))}

                  {patrolAlerts.map((pa) => (
                    <div
                      key={`pa-${pa.streamId}`}
                      className="sf-alert-strip"
                      data-tone="warn"
                      style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                        <Badge tone="warn">巡检告警</Badge>
                        <span style={{ fontSize: 12, fontWeight: 500, color: "var(--sf-ink)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {`${pa.name}：${pa.alert}`}
                        </span>
                      </div>
                      {pa.leaderBotName && <CoordTag>{pa.leaderBotName}</CoordTag>}
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* 2. Branch Streams (ABOVE Key Results, multi-session timeline tree rollups) */}
            <section className="sf-glass" style={{ overflow: "hidden" }}>
              <div className="sf-tech-head">
                <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                  <span className="sf-tech-code">// 02</span>
                  <strong style={{ fontSize: 13, fontWeight: 700 }}>分支工作线</strong>
                  <CoordTag>{`${activeStreams.length} 活跃 / ${detail.streams.length} 总计`}</CoordTag>
                </div>
                <button type="button" className="sf-btn sf-btn-sm" onClick={() => openDrawer("streams")}>
                  + 管理工作线
                </button>
              </div>

              {detail.streams.length === 0 ? (
                <div style={{ padding: "18px 14px", fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                  尚未划分分支工作线。
                </div>
              ) : (
                <div>
                  {detail.streams.map((s: StreamDto) => {
                    const streamSessions = detail.sessions.filter((x) => x.streamId === s.streamId);
                    const isExpanded = expandedStreamId === s.streamId;
                    const pct = s.progress.fraction !== null ? Math.round(s.progress.fraction * 100) : null;
                    return (
                      <div key={s.streamId} className="sf-lane-row" data-archived={s.status === "archived" ? "true" : undefined}>
                        <div className="sf-lane-head">
                          <button
                            type="button"
                            className="sf-btn sf-btn-ghost sf-btn-sm"
                            style={{ padding: "1px 5px", minWidth: 20 }}
                            onClick={() => setExpandedStreamId((cur) => (cur === s.streamId ? null : s.streamId))}
                            title="展开查看该工作线下各会话的时间线任务树摘要"
                          >
                            {isExpanded ? "▾" : "▸"}
                          </button>
                          <span className="sf-lane-title" style={{ flex: 1 }}>{s.name}</span>
                          {s.leaderBotName && <CoordTag>{s.leaderBotName}</CoordTag>}
                          {s.progressWeight !== null && <CoordTag>{`W${s.progressWeight}`}</CoordTag>}
                          <span
                            className="sf-mono"
                            style={{
                              fontSize: 13,
                              fontWeight: 700,
                              color: s.progress.blockedLeaves > 0 ? "var(--sf-warn)" : "var(--sf-ink)",
                              minWidth: 38,
                              textAlign: "right",
                            }}
                          >
                            {pct === null ? "—" : `${pct}%`}
                          </span>
                        </div>

                        <ElectronicTrack4
                          done={s.progress.doneLeaves}
                          active={s.progress.activeLeaves}
                          blocked={s.progress.blockedLeaves}
                          total={s.progress.totalLeaves}
                          height={5}
                          label={`${s.name} 进度`}
                        />

                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                          <div className="sf-mono" style={{ fontSize: 11, color: "var(--sf-ink-3)", display: "flex", gap: 10 }}>
                            <span>完成 {s.progress.doneLeaves}/{s.progress.totalLeaves}</span>
                            <span>进行中 {s.progress.activeLeaves}</span>
                            {s.progress.blockedLeaves > 0 && (
                              <span style={{ color: "var(--sf-warn)", fontWeight: 600 }}>阻塞 {s.progress.blockedLeaves}</span>
                            )}
                          </div>

                          <div className="sf-lane-sessions">
                            {streamSessions.map((sess) => (
                              <button
                                key={sess.sessionUid}
                                type="button"
                                className="sf-session-chip"
                                onClick={() =>
                                  props.openSession
                                    ? props.openSession(sess.sessionId)
                                    : setExpandedStreamId(s.streamId)
                                }
                                title={`${sess.title || sess.sessionId}（${sess.status}）`}
                              >
                                <StatusDot
                                  tone={sess.status === "active" ? "accent" : sess.status === "idle" ? "warn" : "neutral"}
                                />
                                <span>{sess.botName}</span>
                              </button>
                            ))}
                          </div>
                        </div>

                        {/* Expanded Multi-Session Code-Terminal Timeline Tree */}
                        {isExpanded && (
                          <div className="sf-code-tree" style={{ marginTop: 4 }}>
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", color: "var(--sf-ink-3)", fontSize: 11 }}>
                              <span>{`stream::${s.key}  // ${streamSessions.length} active-linked session(s)`}</span>
                              <button
                                type="button"
                                className="sf-btn sf-btn-ghost sf-btn-sm"
                                style={{ padding: "0 6px", fontSize: 11 }}
                                onClick={() => openDrawer("sessions")}
                              >
                                管理归属
                              </button>
                            </div>
                            {streamSessions.length === 0 ? (
                              <div style={{ color: "var(--sf-ink-3)" }}>
                                {"└── (empty) 暂未归入会话，点击「管理归属」认领"}
                              </div>
                            ) : (
                              streamSessions.map((sess, sIdx) => {
                                const tl = sess.timelineSummary;
                                const isLastSess = sIdx === streamSessions.length - 1;
                                const branch = isLastSess ? "└──" : "├──";
                                const pipe = isLastSess ? "    " : "│   ";
                                const rows: Array<{ readonly tag: string; readonly color: string; readonly text: string }> = tl
                                  ? [
                                      ...tl.parts.blocked.titles.map((t) => ({ tag: "BLK", color: "var(--sf-warn)", text: t })),
                                      ...tl.parts.active.titles.map((t) => ({ tag: "RUN", color: "var(--sf-zone-accent)", text: t })),
                                      ...tl.parts.done.titles.slice(0, 3).map((t) => ({ tag: "OK ", color: "var(--sf-ok)", text: t })),
                                      ...tl.parts.pending.titles.slice(0, 2).map((t) => ({ tag: "QUE", color: "var(--sf-ink-3)", text: t })),
                                    ]
                                  : [];
                                return (
                                  <div key={sess.sessionUid} style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                                      <span style={{ color: "var(--sf-ink)", fontWeight: 600 }}>
                                        <span style={{ color: "var(--sf-ink-3)" }}>{`${branch} `}</span>
                                        {`${sess.title || sess.sessionId} `}
                                        <span style={{ color: "var(--sf-zone-accent)", fontWeight: 500 }}>{`@${sess.botName}`}</span>
                                      </span>
                                      <span style={{ color: "var(--sf-zone-accent)", fontWeight: 700, flexShrink: 0 }}>
                                        {tl ? `${Math.round(tl.progress * 100)}% [${tl.parts.done.leaves}/${tl.totalLeaves}]` : "[NO_TREE]"}
                                      </span>
                                    </div>
                                    {rows.map((r, rIdx) => (
                                      <div key={`${sess.sessionUid}-${rIdx}`} style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                                        <span style={{ color: "var(--sf-ink-3)" }}>
                                          {`${pipe}${rIdx === rows.length - 1 ? "└──" : "├──"} `}
                                        </span>
                                        <span style={{ color: r.color, fontWeight: 700 }}>{`[${r.tag}]`}</span>
                                        <span style={{ color: "var(--sf-ink-2)" }}>{` ${r.text}`}</span>
                                      </div>
                                    ))}
                                  </div>
                                );
                              })
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* 3. Key Results (BELOW Streams, concise scannable list with modal edit) */}
            <section className="sf-glass" style={{ overflow: "hidden" }}>
              <div className="sf-tech-head" style={{ borderBottom: krExpanded ? "1px solid var(--sf-hairline)" : "none" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                  <button
                    type="button"
                    className="sf-btn sf-btn-ghost sf-btn-sm"
                    style={{ padding: "1px 5px" }}
                    onClick={() => setKrExpanded((v) => !v)}
                  >
                    {krExpanded ? "▾" : "▸"}
                  </button>
                  <span className="sf-tech-code">// 03</span>
                  <strong style={{ fontSize: 13, fontWeight: 700 }}>关键成果</strong>
                  <CoordTag>
                    {`${detail.keyResults.filter((k) => k.status === "achieved").length}/${detail.keyResults.length}`}
                  </CoordTag>
                </div>
                <button type="button" className="sf-btn sf-btn-sm" onClick={() => openDrawer("krs")}>
                  管理 KR
                </button>
              </div>

              {krExpanded && (
                <div style={{ padding: "4px 13px 8px" }}>
                  {detail.keyResults.length === 0 ? (
                    <div style={{ padding: "10px 0", fontSize: 12, color: "var(--sf-ink-3)" }}>暂无关键成果。</div>
                  ) : (
                    detail.keyResults.map((kr) => {
                      const meta = KR_TONE[kr.status] ?? { label: kr.status, tone: "neutral" as const };
                      return (
                        <div
                          key={kr.krId}
                          style={{
                            padding: "7px 0",
                            borderTop: "1px solid var(--sf-hairline)",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 10,
                          }}
                        >
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: 12.5, fontWeight: 500, color: "var(--sf-ink)" }}>{kr.title}</div>
                            <div style={{ fontSize: 11, color: "var(--sf-ink-3)" }}>
                              {kr.streamName ? `${kr.streamName} · ` : ""}
                              {kr.ownerBotName ?? "未指派"}
                            </div>
                          </div>
                          <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
                            <Badge tone={meta.tone}>{meta.label}</Badge>
                            <span className="sf-mono" style={{ fontSize: 11.5, fontWeight: 600, minWidth: 32, textAlign: "right" }}>
                              {kr.progressPct}%
                            </span>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              )}
            </section>
          </div>

          {/* RIGHT: Live Steering Console (Full-Height Liquid Glass Command Deck) */}
          <div className="sf-proj-right">
            <SteeringConsole
              projectKey={project.key}
              projectId={project.projectId}
              rooms={detail.rooms}
              selectedRoomId={selectedRoomId}
              onSelectRoom={setSelectedRoomId}
              steeringRoomId={detail.steeringRoom?.roomId ?? null}
              memberships={memberships}
              streams={detail.streams}
              messages={messages}
              onMessagesChanged={async () => {
                if (selectedRoomId) await loadRoomMessages(selectedRoomId);
              }}
              onProjectChanged={refreshAll}
              openSession={props.openSession}
              onError={setError}
              onNotice={setNotice}
            />
          </div>
        </div>
      )}

      {/* Unified Right-Docked Liquid Glass Management Drawer */}
      <ProjectManageDrawer
        open={drawerOpen}
        tab={drawerTab}
        onTabChange={setDrawerTab}
        onClose={() => setDrawerOpen(false)}
        detail={detail}
        memberships={memberships}
        bots={bots}
        projects={projects}
        unassigned={unassigned}
        openSession={props.openSession}
        onRefresh={refreshAll}
        onSelectProject={setSelectedKey}
        onError={setError}
        onNotice={setNotice}
      />
    </div>
  );
}
